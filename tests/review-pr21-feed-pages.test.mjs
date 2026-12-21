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

async function replay({ data_dir, source, events }) {
  const input = join(data_dir, 'source.json'), cli = join(data_dir, 'replay.mjs');
  await writeFile(input, JSON.stringify(source));
  await writeFile(cli, 'for(const e of ' + JSON.stringify(events) + ')console.log(JSON.stringify(e))');
  const p = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', 'examples/python-consumer.py', '--cli', cli, '--source', input, '--data-dir', data_dir],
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
      db.prepare('UPDATE records SET json=?, content_hash=? WHERE id=?').run(JSON.stringify(row), row.content_hash, i + 1);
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
  ['anonymous row and blank term', R(null, 'b'), partial, p => { p.tags = ['']; }]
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
