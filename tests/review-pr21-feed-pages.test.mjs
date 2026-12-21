import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, executeCleanup, exportRun, hash, planCleanup, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { atom, feedSource, rss } from './feed-fixture.mjs';

const normal = { adapter: 'feed' };
const partial = { adapter: 'feed', fields: { label: 'title', tags: 'categories' } };
const renamed = { adapter: 'feed', fields: { key: 'title', change: 'updated' }, id_field: 'key' };
const R = (...ids) => rss(ids.map(id => '<item><title>' + (id ?? 'guest') + '</title>' +
  (id ? '<guid isPermaLink="false">' + id + '</guid>' : '') + '</item>').join(''));
// A blank term identifies Atom even when the update time isn't selected.
const A = (...ids) => atom(ids.map(id => {
  const name = id.replace('!', '');
  return '<a:entry><a:id>' + name + '</a:id><a:title>' + name + '</a:title><a:updated>now</a:updated>' +
    (id.startsWith('!') ? '<a:category term=""/>' : '') + '</a:entry>';
}).join(''));

async function sample(t, pages, extraction = normal, { redirect = false, cut, inject } = {}) {
  let version = 0, hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (redirect && req.url !== '/doc') return res.writeHead(302, { location: '/doc' }).end();
    res.writeHead(200, { 'content-type': 'application/xml' }).end(pages[version++]);
  });
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-feed-pages-'));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(data_dir, { recursive: true, force: true });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const source = feedSource({ respect_robots_txt: false, extraction });
  const seed_urls = pages.map((_, i) => 'http://127.0.0.1:' + server.address().port + '/' + i);
  const events = [], request = { schema_version: '4', source_id: source.source_id, seed_urls };
  if (inject) {
    const commit = RunStore.prototype.commitPage;
    t.mock.method(RunStore.prototype, 'commitPage', function (page, records, ...rest) {
      inject(records[1].payload);
      records[1].content_hash = hash(records[1].payload);
      return commit.call(this, page, records, ...rest);
    });
  }
  if (cut !== undefined) {
    const append = RunStore.prototype.appendEvent;
    let count = 0;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...rest) {
      if (['record_committed', 'page_result'].includes(event.type) && count++ === cut) throw new Error('cut');
      return append.call(this, event, ...rest);
    });
  }
  const run = async () => {
    for await (const e of collect(request, { source, data_dir })) events.push(e);
  };
  if (cut !== undefined || inject) await assert.rejects(run(), { code: 'STORAGE_ERROR' });
  else {
    await run();
    assert.equal(events.at(-1).data.status, 'success');
  }
  t.mock.restoreAll();
  const id = events[0].run_id, dir = join(data_dir, 'runs', id);
  const before = hits;
  return { data_dir, source, events, id, dir, noFetch: () => assert.equal(hits, before) };
}

async function replay({ data_dir, source, events }, mode = 'collect') {
  const input = join(data_dir, 'source.json'), cli = join(data_dir, 'replay.mjs');
  await writeFile(input, JSON.stringify(source));
  await writeFile(cli, 'for(const e of ' + JSON.stringify(events) + ')console.log(JSON.stringify(e))');
  const args = mode === 'collect' ? [] : ['--run-id', events[0].run_id];
  if (mode !== 'id only') args.push('--source', input);
  const p = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', 'examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir, ...args],
    { encoding: 'utf8', timeout: 20000, cwd: new URL('../', import.meta.url) });
  assert.ifError(p.error);
  return { status: p.status, error: p.stderr, rows: p.stdout.split('\n').filter(Boolean).map(JSON.parse) };
}

// Keep the row hash, job and all delivered events consistent across representations.
function edit({ events, dir }, mutate) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    const rows = db.prepare('SELECT json FROM records ORDER BY id').all().map(r => JSON.parse(r.json));
    const page = JSON.parse(db.prepare('SELECT result FROM jobs ORDER BY position DESC LIMIT 1').get().result);
    mutate(rows, page);
    for (const [i, row] of rows.entries()) {
      row.content_hash = hash(row.payload);
      db.prepare('UPDATE records SET json=?, record_key=?, content_hash=? WHERE id=?')
        .run(JSON.stringify(row), row.record_key, row.content_hash, i + 1);
    }
    db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(page), page.request_id);
    let i = 0;
    for (const e of events) {
      if (e.type === 'record_committed') e.data = rows[i++];
      if (e.type === 'page_result' && e.data.request_id === page.request_id) e.data = page;
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(e), e.seq);
    }
  } finally { db.close(); }
}

const asAtom = p => { p.updated = 'now'; p.content_type = null; };
const asRss = p => { p.updated = null; p.content_type = 'html'; };
const storage = { code: 'STORAGE_ERROR' };
const delivered = env => env.events.filter(e => e.type === 'record_committed').map(e => e.data);

for (const [label, xml, rule, change] of [
  ['RSS then Atom', R('a', 'b'), normal, asAtom],
  ['Atom then RSS', A('a', 'b'), normal, asRss],
  ['renamed with explicit ID', R('a', 'b'), renamed, p => { p.change = 'now'; }],
  ['anonymous row and blank term', R(null, 'b'), partial, p => { p.tags = ['']; }],
  ['anonymous row and padded term', R(null, 'b'), partial, p => { p.tags = [' Q']; }]
]) {
  test('feed format mismatch rolls back the page / ' + label, async t => {
    const env = await sample(t, [xml], rule, { inject: change });
    assert.equal(delivered(env).length, 0);
    const db = new DatabaseSync(join(env.dir, 'run.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 0); }
    finally { db.close(); }
  });
  for (const reader of ['journal', 'Python']) test('feed format mismatch / ' + label + ' / ' + reader, async t => {
    const env = await sample(t, [xml], rule);
    edit(env, rows => change(rows[1].payload));
    if (reader === 'Python') {
      const p = await replay(env);
      assert.equal(p.status, 1);
      assert.match(p.error, /Invalid record feed/);
      assert.deepEqual(p.rows, delivered(env).slice(0, 1));
    } else {
      const opts = { data_dir: env.data_dir, run_ids: [env.id], retain_days: 0 };
      for (const format of ['csv', 'jsonl', 'json'])
        await assert.rejects(exportRun(env.id, { data_dir: env.data_dir, format }), storage);
      assert.equal((await planCleanup(opts)).entries.find(e => e.run_id === env.id).reason, 'invalid_journal');
      assert.equal((await executeCleanup(opts)).totals.deleted_runs, 0);
    }
    env.noFetch();
  });
}

for (const cut of [0, 1, 2]) test('feed format mismatch across recovery / cut ' + cut, async t => {
  const env = await sample(t, [R('a', 'b')], normal, { cut });
  assert.equal(delivered(env).length, cut);
  edit(env, rows => asAtom(rows[1].payload));
  const logs = () => Promise.all(['run.sqlite', 'events.jsonl', 'records.jsonl'].map(f => readFile(join(env.dir, f))));
  const before = await logs();
  await assert.rejects(Array.fromAsync(resume(env.id, { data_dir: env.data_dir })), storage);
  assert.deepEqual(await logs(), before);
  env.noFetch();
});

for (const [label, pages, redirect = false] of [
  ['RSS cannot fill Atom gap', [R('a'), A('b')]],
  ['Atom cannot fill RSS gap', [A('a'), R('b')]],
  ['anonymous position cannot fill Atom gap', [R(null), A('b')], true],
  ['no fresh records', [R('a'), A('b'), R('a')]],
  // The blank term makes the last a a fresh Atom version. It still has
  // the same key, so it cannot fill a second slot on that page.
  ['two versions of the same key', [R('b'), A('a'), A('!a')]]
]) for (const reader of ['journal', 'Python']) test('feed deduplication / ' + label + ' / ' + reader, async t => {
  const env = await sample(t, pages, normal, { redirect });
  edit(env, (_, page) => { assert.equal(page.record_count, 1); page.record_count = 2; });
  if (reader === 'journal') await assert.rejects(exportRun(env.id, { data_dir: env.data_dir, format: 'json' }), storage);
  else {
    const p = await replay(env);
    assert.equal(p.status, 1);
    assert.match(p.error, /Invalid successful page/);
    assert.deepEqual(p.rows, delivered(env));
  }
  env.noFetch();
});

for (const [label, pages, rule, redirect, count] of [
  ['redirected format change', [R('a'), A('b'), R('c')], normal, true, 3],
  ['same ID changes format', [R('a'), A('a'), R('a', 'b'), A('a', 'c')], normal, false, 4],
  ['empty and fully deduplicated pages', [A('a', 'b'), R(), A('a', 'b'), R('c')], normal, false, 3],
  ['fully reused RSS page after Atom', [R('a', 'b'), A('a'), R('a', 'b')], normal, false, 3],
  ['hidden metadata in RSS', [R(null, 'a'), A('a', '!b')], partial, false, 3],
  ['hidden metadata in Atom', [A('!b', 'a'), R('a', null)], partial, false, 3],
  ['positional gap after Atom', [R(null, 'a'), A('b'), R(null, 'c')], normal, true, 4],
  ['explicit ID independent of native ID', [R(null), A('a'), R(null, 'b')], renamed, false, 3]
]) test('feed format compatible / ' + label, async t => {
  const env = await sample(t, pages, rule, { redirect });
  const p = await replay(env);
  assert.equal(p.status, 0, p.error);
  assert.equal(p.rows.length, count);
  assert.deepEqual(p.rows, delivered(env));
  assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, count);
  env.noFetch();
});

// The adapter trims text, strips only XML whitespace from native IDs,
// and preserves attribute values on Atom categories and content types.
const explicit = { adapter: 'feed', fields: { key: 'title', guid: 'id' }, id_field: 'key' };
function setIdentity(row, id) {
  row.source_record_id = id;
  row.record_key = hash([row.source_id, 'id', id]);
}
for (const [label, xml, rule, change] of [
  ['RSS title', R('a'), normal, p => { p.title = '\u00a0A'; }],
  ['RSS category', R('a'), normal, p => { p.categories = ['ok', 'B ']; }],
  ['RSS summary', R('a'), normal, p => { p.summary = 'D\n'; p.content = 'body'; }],
  ['RSS author', R('a'), normal, p => { p.authors = ['A', '\uFEFFB']; }],
  ['Atom author', A('a'), normal, p => { p.authors = ['A\t']; }],
  ['Atom content', A('a'), normal, p => { p.content = 'C\r'; p.content_type = 'text'; }],
  ['Atom published', A('a'), normal, p => { p.published = 'date\u3000'; }],
  ['renamed updated', A('a'), renamed, p => { p.change = '\u2028now'; }],
  ['custom native ID', A('a'), explicit, p => { p.guid = ' x'; }],
  ['projected native ID', R('a'), normal, (p, row) => { setIdentity(row, p.id = 'x\n'); }],
  ['hidden native ID', A('a'), partial, (_, row) => { setIdentity(row, '\tx'); }],
  ['XML chars RSS title', R('a'), normal, p => { p.title = 'A\0B'; }],
  ['XML chars summary', R('a'), normal, p => { p.summary = 'A\bB'; p.content = 'Body'; }],
  ['XML chars RSS category', R('a'), normal, p => { p.categories = ['ok', 'A\vB']; }],
  ['XML chars author', A('a'), normal, p => { p.authors = ['ok', 'A\fB']; }],
  ['XML chars Atom category', A('a'), partial, p => { p.tags = ['', 'A\u000eB']; }],
  ['XML chars content type', A('a'), normal, p => { p.content_type = 'A\u001fB'; }],
  ['XML chars Atom body', A('a'), normal, p => { p.content_type = 'text'; p.content = 'A\ud800B'; }],
  ['XML chars renamed update', A('a'), renamed, p => { p.change = 'A\udfffB'; }],
  ['XML chars published', R('a'), normal, p => { p.published = 'A\ufffeB'; }],
  ['XML chars projected ID', A('a'), explicit, p => { p.guid = 'A\uffffB'; }],
  ['XML chars hidden ID', R('a'), partial, (_, row) => { setIdentity(row, 'A\u0001B'); }],
  ['XML chars hidden surrogate', A('a'), partial, (_, row) => { setIdentity(row, 'A\udbffB'); }],
  ['XML chars custom ID', A('a'), renamed, (p, row) => { setIdentity(row, p.key = 'A\udc00B'); }],
  ['XML chars reversed surrogates', A('a'), normal, p => { p.title = '\udc00\ud800'; }],
  ['relative link', R('a'), normal, p => { p.link = '/story'; }],
  ['raw space in link', A('a'), normal, p => { p.link = 'https://example.org/a b'; }],
  ['missing host', A('a'), normal, p => { p.content_url = 'http:///story'; }],
  ['non-HTTP external content', A('a'), normal, p => { p.content_url = 'urn:story'; }],
  ['overlong external content', A('a'), normal, p => { p.content_url = 'http://a/' + 'x'.repeat(8184); }],
  ...[
    ['empty hostname', 'link', 'http://:123/path'],
    ['uppercase hostname', 'content_url', 'https://EXAMPLE.org/path'],
    ['short IPv4', 'link', 'http://127.1/path'],
    ['uncompressed IPv6', 'content_url', 'https://[0:0:0:0:0:0:0:1]/'],
    ['malformed IPv6', 'link', 'http://[a:b]/path'],
    ['empty port', 'content_url', 'https://example.org:/path'],
    ['default port', 'link', 'https://example.org:443/path'],
    ['leading zero in port', 'content_url', 'http://example.org:081/'],
    ['port overflow', 'link', 'http://example.org:65536/'],
    ['path backslash', 'content_url', 'https://example.org/a\\b'],
    ['encoded parent', 'link', 'https://example.org/a/.%2e/b'],
    ['current segment', 'content_url', 'http://example.org/a/./b'],
    ['raw path delimiter', 'link', 'http://example.org/a{b}'],
    ['raw query quote', 'content_url', "https://example.org/?q='X'"],
    ['raw fragment delimiter', 'link', 'https://example.org/#<x>'],
    ['filtered query name', 'content_url', 'https://example.org/?x=1&api%5Fkey']
  ].map(([label, field, value]) => ['canonical URL ' + label, field === 'link' ? R('a') : A('a'), normal,
    p => { p[field] = value; }])
]) for (const reader of ['journal', 'Python']) test('feed stored text / ' + label + ' / ' + reader, async t => {
  const env = await sample(t, [xml], rule);
  edit(env, ([row]) => change(row.payload, row));
  if (reader === 'journal') {
    await assert.rejects(exportRun(env.id, { data_dir: env.data_dir, format: 'jsonl' }), storage);
  } else {
    const p = await replay(env);
    assert.equal(p.status, 1);
    assert.match(p.error, /Invalid record feed/);
    assert.deepEqual(p.rows, []);
  }
  env.noFetch();
});

for (const [label, input, expected] of [
  ['default port and path', 'https://EXAMPLE.org:443/a/../b', 'https://example.org/b'],
  ['short IPv4', 'http://127.1:000/path', 'http://127.0.0.1:0/path'],
  ['IPv6 and max port', 'https://[0:0::1]:65535/', 'https://[::1]:65535/'],
  ['international host', 'https://例子.测试/a b', 'https://xn--fsqu00a.xn--0zwm56d/a%20b'],
  ['empty delimiters', 'https://example.org//?#', 'https://example.org//?#'],
  ['opaque escapes', 'https://example.org/%2F/%2ea/%25?name=token#?api_key', 'https://example.org/%2F/%2ea/%25?name=token#?api_key'],
  ['escaped dot segment', 'https://example.org/a/%2E%2e/b?x=1&amp;x=2', 'https://example.org/b?x=1&x=2']
]) test('feed canonical URL round trip / ' + label, async t => {
  const rule = { adapter: 'feed', fields: { story: 'link', external: 'content_url' }, id_field: 'story' };
  const xml = A('a').replace('</a:entry>', '<a:link href="' + input + '"/><a:content src="' + input + '"/></a:entry>');
  const env = await sample(t, [xml], rule);
  const [row] = delivered(env);
  assert.equal(row.source_record_id, expected);
  assert.deepEqual(row.payload, { story: expected, external: expected });
  const p = await replay(env);
  assert.equal(p.status, 0, p.error);
  assert.deepEqual(p.rows, [row]);
  assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, 1);
  env.noFetch();
});

const paddedAtom = atom('<a:entry><a:id> &#160;id&#xFEFF; </a:id><a:title> A  B </a:title>' +
  '<a:updated> now </a:updated><a:category term=" Q "/><a:content type=" text "> C </a:content>' +
  '<a:link href="https://[::1]:8123/a b?q=@x#frag"/></a:entry>');
const legal = 'A\t\n\r \u0085\ud7ff\ue000\ufffd\u{10000}\u{1fffe}\u{10ffff}中文😀B';
const references = Array.from(legal, c => '&#' + c.codePointAt(0) + ';').join('');
const legalAtom = atom('<a:entry><a:id>' + references + '</a:id><a:title>Title</a:title><a:updated>now</a:updated>' +
  '<a:category term="' + references + '"/><a:content type="' + references + '">Body</a:content></a:entry>');
for (const [label, xml, rule, expected] of [
  ['XML chars RSS references', rss('<item><title>' + references + '</title><author>' + references +
    '</author></item>'), normal, { title: legal, authors: [legal] }],
  ['XML chars Atom attributes', legalAtom, normal, { id: legal, content_type: legal, categories: [legal] }],
  ['XML chars hidden boundaries', legalAtom, partial, { label: 'Title', tags: [legal] }],
  ['XML chars literal escapes', rss('<item><title>&amp;#0; \\ud800</title></item>'), normal, { title: '&#0; \\ud800' }],
  ['attributes', paddedAtom, normal, { id: '\u00a0id\uFEFF', categories: [' Q '], content_type: ' text ',
    title: 'A  B', content: 'C', updated: 'now', link: 'https://[::1]:8123/a%20b?q=@x#frag' }],
  ['custom ID from type', paddedAtom, { adapter: 'feed', fields: { key: 'content_type' }, id_field: 'key' }, { key: ' text ' }],
  ['unmapped ID', paddedAtom, partial, { label: 'A  B', tags: [' Q '] }],
  ['internal whitespace', rss('<item><title>&#133;A&#9; B&#133;</title><author>A  B</author>' +
    '<category> Q&#10;R </category></item>'), normal, { title: '\u0085A\t B\u0085', authors: ['A  B'], categories: ['Q\nR'] }],
  ['link limit', A('a').replace('</a:entry>', '<a:content src="http://a/' + 'x'.repeat(8183) + '"/></a:entry>'),
    normal, { content_url: 'http://a/' + 'x'.repeat(8183) }]
]) test('feed stored text preserved / ' + label, async t => {
  const env = await sample(t, [xml], rule);
  const [row] = delivered(env);
  for (const [k, value] of Object.entries(expected)) assert.deepEqual(row.payload[k], value);
  const p = await replay(env);
  assert.equal(p.status, 0, p.error);
  assert.deepEqual(p.rows, [row]);
  assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, 1);
  env.noFetch();
});

for (const mode of ['with source', 'id only']) {
  test('resume keys / later redirected page / ' + mode, async t => {
    const env = await sample(t, [R('a', null, 'b'), R('a', null, 'c', null)], normal, { cut: 3, redirect: true });
    env.events = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    // The first page only needs its result. The next page reuses two rows
    // from before the interruption, then delivers an ID and position 3.
    assert.equal(env.events[1].type, 'page_result');
    const rows = delivered(env);
    assert.deepEqual(rows.map(row => row.source_record_id), ['c', null]);
    const last = rows[1], key = i => hash([last.source_id, 'url-position', last.url, i]);
    assert.equal(last.record_key, key(3));
    const good = await replay(env, mode);
    assert.equal(good.status, 0, good.error);
    assert.deepEqual(good.rows, rows);
    last.record_key = key(0);
    const bad = await replay(env, mode);
    assert.equal(bad.status, 1, bad.error);
    assert.match(bad.error, /Invalid successful page/);
  });

  for (const cut of [0, 1, 2, 3]) test('resume keys / valid suffix ' + cut + ' / ' + mode, async t => {
    const env = await sample(t, [R(null, 'a', null)], normal, { cut, redirect: true });
    env.events = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    assert.equal(env.events[0].type, 'run_resumed');
    const result = await replay(env, mode);
    assert.equal(result.status, 0, result.error);
    assert.equal(result.rows.length, 3 - cut);
    assert.deepEqual(result.rows, delivered(env));
    env.noFetch();
  });

  for (const [label, ids, change] of [
    ['past end', ['old', null], (rows, key) => { rows[0].record_key = key(2); }],
    ['initial URL', ['old', null], (rows, key, page) => { rows[0].record_key = key(1, page.url); }],
    ['another source', ['old', null], (rows, key) => { rows[0].record_key = key(1, undefined, 'other'); }],
    ['reversed', ['old', null, null], ([a, b]) => { [a.record_key, b.record_key] = [b.record_key, a.record_key]; }],
    ['no room before', ['old', 'a', null], (rows, key) => { rows[1].record_key = key(0); }],
    ['no room after', ['old', null, 'a'], (rows, key) => { rows[0].record_key = key(2); }],
    ['wrong ID key', ['old', 'a'], ([row]) => { row.record_key = hash([row.source_id, 'id', 'b']); }]
  ]) test('resume keys / ' + label + ' / ' + mode, async t => {
    const env = await sample(t, [R(...ids)], normal, { cut: 1, redirect: true });
    env.events = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    const rows = delivered(env), page = env.events.find(e => e.type === 'page_result').data;
    assert.notEqual(page.url, page.final_url);
    const key = (i, url = page.final_url, scope = env.source.source_id) => hash([scope, 'url-position', url, i]);
    change(rows, key, page);
    const result = await replay(env, mode);
    assert.equal(result.status, 1, result.error);
    assert.match(result.error, /Invalid (successful page|record identity)/);
    // A configured ID is checked immediately. Positions need the page count.
    assert.deepEqual(result.rows, label === 'wrong ID key' && mode === 'with source' ? [] : rows);
    env.noFetch();
  });
}
