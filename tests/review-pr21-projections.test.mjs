import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, executeCleanup, exportRun, hash, planCleanup, readRun, resume } from '../dist/index.js';
import { discoverySource } from './discovery-fixture.mjs';

const item = {
  profile: { id: 'a', flags: [true, false, 0], name: 'A', '': 0, length: 9 },
  'profile.id': 'literal', 'profile,id': 'comma', items: [{ name: 'first' }],
  constructor: { value: 'own' }, blank: null, '😀': 'unicode'
};
const json = { adapter: 'json', id_field: 'id', required_fields: ['id'], fields: {
  id: ['profile', 'id'], alias: ['profile', 'id'], other: ['profile', 'id'],
  dotted: ['profile.id'], comma: ['profile,id'], zero: ['profile', ''], size: ['profile', 'length'],
  flags: ['profile', 'flags'], active: ['profile', 'flags', '0'], profile: ['profile'],
  first: ['items', '0', 'name'], padded: ['items', '00'], items: ['items'], length: ['items', 'length'],
  absent: ['missing'], below: ['blank', 'hidden'], own: ['constructor', 'value'], emoji: ['😀'], raw: []
} };
const alias = { ...json, fields: { id: ['profile', 'id'], copy: ['profile', 'id'] } };
const html = { adapter: 'html', id_field: 'id', required_fields: ['id'], fields: {
  id: { selector: 'p' }, copy: { selector: 'p', attribute: 'text' },
  different: { selector: 'p', attribute: 'title' }, second: { selector: 'div' }
} };
const pageRule = { adapter: 'html', required_fields: ['label'], fields: { label: { selector: 'b' } } };
const htmlRules = {
  htmlDocument: { ...pageRule, id_field: 'key', fields: {
    key: { selector: 'article', attribute: 'data-id' }, label: { selector: 'b' },
    whole: { selector: ':scope' }, attr: { selector: ':scope', attribute: 'lang' },
    optional: { selector: 'em' }, missing: { selector: 'aside' }, raw: { selector: 'b', attribute: 'title' }
  } },
  htmlRow: { ...pageRule, item_selector: 'article', fields: {
    label: { selector: 'b' }, self: { selector: ':scope' }, key: { selector: ':scope', attribute: 'data-id' },
    empty: { selector: 'em', attribute: 'title' }, text: { selector: 'em', attribute: 'text' },
    absent: { selector: 'del' }, child: { selector: 'del', attribute: 'id' }
  } },
  htmlSparse: { ...pageRule, fields: {
    label: { selector: 'b' }, only: { selector: 'i', attribute: 'title' },
    absent: { selector: 'em', attribute: 'lang' }, spaced: { selector: 'b', attribute: 'TEXT' }
  } }
};
const feed = { adapter: 'feed', id_field: 'id', fields: { id: 'title', copy: 'title', tags: 'categories', tags2: 'categories' } };
const feedRules = {
  rss: { adapter: 'feed' },
  rssAnonymous: { adapter: 'feed' },
  rssHidden: { adapter: 'feed', fields: { target: 'link', heading: 'title' } },
  rssNoSummary: { adapter: 'feed', fields: { heading: 'title', body: 'content', changed: 'updated' } },
  rssRenamed: { adapter: 'feed', id_field: 'heading',
    fields: { heading: 'title', title: 'authors', authors: 'summary', labels: 'categories', guid: 'id' } },
  atom: { adapter: 'feed' },
  atomInline: { adapter: 'feed' },
  atomTags: { adapter: 'feed', fields: { terms: 'categories' } },
  atomSparse: { adapter: 'feed', id_field: 'key', fields: { key: 'title', external: 'content_url', body: 'content' } },
};
const hits = [];
let root, base;
const server = createServer((req, res) => {
  hits.push(req.url);
  if (req.url === '/html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<p title="other">A</p><div>B</div>');
  if (req.url.startsWith('/html')) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    .end('<html lang="en"><main><article data-id="42"><b title="  a&#9; b " text=" a  b "> A&nbsp; B </b>' +
      '<em title=""></em><i title="only"></i></article>' +
      (req.url === '/htmlMany' ? '<article><b>next</b></article>' : '') + '</main></html>');
  if (req.url === '/feed') return res.writeHead(200, { 'content-type': 'application/rss+xml' })
    .end('<rss version="2.0"><channel><title>T</title><description>D</description><link>https://example.org</link>' +
      '<item><title>A</title><category>one</category><category>two</category></item></channel></rss>');
  if (req.url.startsWith('/rss')) {
    const extra = req.url === '/rss' || req.url === '/rssRenamed'
      ? '<guid isPermaLink="false">id</guid><description>Text</description><author>A</author><category>X</category>' : '';
    return res.writeHead(200, { 'content-type': 'application/rss+xml' })
      .end('<rss version="2.0"><channel><title>T</title><link>https://example.org/</link><description>D</description>' +
        '<item><title>Heading</title>' + extra + '</item></channel></rss>');
  }
  if (req.url.startsWith('/atom')) {
    const content = req.url === '/atomInline' ? '<content type="">Inline</content>' : '<content src="body"/>';
    const title = req.url === '/atomSparse' ? 'Heading' : '';
    return res.writeHead(200, { 'content-type': 'application/atom+xml' })
      .end('<feed xmlns="http://www.w3.org/2005/Atom"><id>F</id><title>T</title><updated>today</updated>' +
        '<entry><id>A</id><title>' + title + '</title><updated>now</updated><category term=""/>' + content + '</entry></feed>');
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(item));
});

async function run(path, extraction, pause = false) {
  const endpoint = base + path, data_dir = await mkdtemp(join(root, 'data-'));
  const source = discoverySource({ respect_robots_txt: false, extraction });
  if (path === '/post') source.http_request = { method: 'POST', endpoint, read_only: true, idempotent: true, json: { q: 1 } };
  const request = { schema_version: '4', source_id: source.source_id, seed_urls: pause ? [endpoint, base + '/next'] : [endpoint] };
  const events = [], stop = new AbortController();
  for await (const event of collect(request, { data_dir, source, pause_signal: stop.signal })) {
    events.push(event);
    if (pause && event.type === 'record_committed') stop.abort();
  }
  const done = events.at(-1).data;
  if (pause) assert.equal(done.lifecycle_state, 'paused');
  else assert.equal(done.status, 'success');
  const id = done.run_id, dir = join(data_dir, 'runs', id);
  const input = join(data_dir, 'source.json'), cli = join(data_dir, 'replay.mjs');
  await writeFile(input, JSON.stringify(source));
  // Make the SQLite row, event and both hashes agree, changing only the
  // relationship between mapped values. Start each case from the valid row.
  function change(mutator) {
    const replay = structuredClone(events);
    const event = replay.find(e => e.type === 'record_committed'), row = event.data;
    mutator(row.payload, row);
    row.content_hash = hash(row.payload);
    if (row.source_record_id !== null) {
      const scope = path === '/post' ? hash([source.source_id, 'POST', endpoint, hash(source.http_request.json)]) : source.source_id;
      row.record_key = hash([scope, 'id', row.source_record_id]);
    }
    const db = new DatabaseSync(join(dir, 'run.sqlite'));
    try {
      assert.equal(db.prepare('UPDATE records SET json=?,record_key=?,content_hash=?')
        .run(JSON.stringify(row), row.record_key, row.content_hash).changes, 1);
      assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq).changes, 1);
    } finally { db.close(); }
    return replay;
  }
  async function python(replay) {
    await writeFile(cli, 'for(const e of JSON.parse(' + JSON.stringify(JSON.stringify(replay)) + ')) console.log(JSON.stringify(e));');
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-B', 'examples/python-consumer.py', '--cli', cli, '--source', input, '--data-dir', data_dir],
      { encoding: 'utf8', timeout: 20000, cwd: new URL('../', import.meta.url) });
    assert.ifError(result.error);
    return result;
  }
  return { change, python, dir, id, data_dir, input, events, export: format => exportRun(id, { data_dir, format }) };
}

const fixtures = {};
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-projections-'));
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  base = 'http://127.0.0.1:' + server.address().port;
  for (const [key, rule] of Object.entries({ json, alias, html, feed, post: json, ...feedRules, ...htmlRules,
    root: { adapter: 'json', required_fields: ['row'], fields: { row: [] } } })) {
    fixtures[key] = await run('/' + key, rule);
  }
});
after(async () => {
  server.closeAllConnections();
  await new Promise(ok => server.close(ok));
  if (root) await rm(root, { recursive: true, force: true });
});

for (const [label, count, remove] of [
  ['two document rows', 2, 'item_selector'],
  ['empty document despite empty marker', 0, 'item_selector'],
  ['empty item list without marker', 0, 'empty_selector']
]) test('HTML page count / ' + label, async () => {
  const f = await run('/htmlMany', { ...pageRule, item_selector: count ? 'article' : 'aside', empty_selector: 'main' });
  assert.equal((await readRun(f.id, { data_dir: f.data_dir })).counts.records, count);
  assert.equal((await f.python(f.events)).status, 0);
  // Keep the frozen source, start event and consumer input in sync.
  const db = new DatabaseSync(join(f.dir, 'run.sqlite'));
  try {
    const config = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='config'").get().value);
    const { source, request, source_adapter } = config;
    delete source.extraction[remove];
    config.config_hash = hash({ source, request, source_adapter });
    db.prepare("UPDATE meta SET value=? WHERE key='config'").run(JSON.stringify(config));
    const start = f.events[0];
    start.data.config_hash = config.config_hash;
    db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(start), start.seq);
    await writeFile(f.input, JSON.stringify(source));
  } finally { db.close(); }
  await assert.rejects(readRun(f.id, { data_dir: f.data_dir }), { code: 'STORAGE_ERROR' });
  await assert.rejects(f.export('json'), { code: 'STORAGE_ERROR' });
  const result = await f.python(f.events);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Invalid (record|.*page)/);
  assert.equal(result.stdout.trim().split('\n').filter(Boolean).length, Math.min(count, 1));
});

const cases = [
  ['json', 're-keyed identifier', (p, row) => { p.id = row.source_record_id = 'b'; }],
  ['json', 'aliases agree but enclosing object differs', (p, row) => { p.other = p.alias = p.id = row.source_record_id = 'b'; }],
  ['json', 'third alias', p => { p.other = 'x'; }],
  ['json', 'boolean and number in a nested array', p => { p.raw.profile.flags[0] = 1; }],
  ['json', 'array element', p => { p.active = 1; }],
  ['json', 'noncanonical array index', p => { p.padded = p.items[0]; }],
  ['json', 'child of array item', p => { p.first = null; }],
  ['json', 'length on an object', p => { p.size = null; }],
  ['json', 'incorrect historical array length', p => { p.length = 2; }],
  ['json', 'array length is not a boolean', p => { p.length = true; }],
  ['json', 'empty member name', p => { p.zero = false; }],
  ['json', 'field under null', p => { p.below = 0; }],
  ['json', 'literal dot', p => { p.dotted = p.id; }],
  ['json', 'own constructor member', p => { p.own = null; }],
  ['json', 'supplementary character in key', p => { p.emoji = 'different'; }],
  ['json', 'absent field must be represented by null', p => { delete p.absent; }],
  ['json', 'unmapped field', p => { p.extra = 0; }],
  ['json', 'renamed optional field', p => { delete p.absent; p.extra = null; }],
  ['root', 'scalar in place of entire record', p => { p.row = 'wrong'; }],
  ['alias', 'duplicate without ancestor', p => { p.copy = 'other'; }],
  ['post', 'POST nested field', p => { p.profile.name = 'other'; }],
  ['html', 'default text and explicit text', p => { p.copy = p.different; }],
  ['html', 'missing repeated field', p => { delete p.copy; }],
  ['htmlDocument', 'HTML missing optional field', p => { delete p.missing; }],
  ['htmlDocument', 'HTML extra field', p => { p.unmapped = null; }],
  ['htmlDocument', 'HTML renamed optional field', p => { delete p.optional; p.other = ''; }],
  ['htmlDocument', 'HTML numeric identity with matching key', p => { p.key = 42; }],
  ['htmlDocument', 'HTML boolean text', p => { p.label = false; }],
  ['htmlDocument', 'HTML object as attribute', p => { p.raw = { key: 'value' }; }],
  ['htmlDocument', 'HTML array as text', p => { p.optional = []; }],
  ['htmlDocument', 'HTML leading space', p => { p.label = ' A B'; }],
  ['htmlDocument', 'HTML trailing space', p => { p.label = 'A B '; }],
  ['htmlDocument', 'HTML repeated space', p => { p.label = 'A  B'; }],
  ['htmlDocument', 'HTML internal tab', p => { p.label = 'A\tB'; }],
  ['htmlDocument', 'HTML nonbreaking space', p => { p.label = 'A\u00a0B'; }],
  ['htmlDocument', 'HTML byte order mark', p => { p.label = 'A\uFEFFB'; }],
  ['htmlDocument', 'HTML null document text', p => { p.whole = null; }],
  ['htmlDocument', 'HTML attribute on document', p => { p.attr = 'en'; }],
  ['htmlDocument', 'HTML empty attribute on document', p => { p.attr = ''; }],
  ['htmlRow', 'HTML missing item text', p => { p.self = p.key = null; }],
  ['htmlRow', 'HTML empty attribute without matching node', p => { p.text = null; }],
  ['htmlRow', 'HTML present attribute with absent text', p => { p.child = 'unexpected'; }],
  ['htmlRow', 'HTML noncanonical explicit text', p => { p.text = ' '; }],
  ['feed', 'explicit title identity', p => { p.copy = 'other'; }],
  ['feed', 'category order', p => { p.tags2.reverse(); }],
  ['rss', 'feed missing scalar', p => { delete p.published; }],
  ['rss', 'feed missing list', p => { delete p.categories; }],
  ['rss', 'feed extra member', p => { p.extra = 'x'; }],
  ['rss', 'feed replaced optional field', p => { delete p.updated; p.unknown = null; }],
  ['rss', 'feed author string', p => { p.authors = 'A'; }],
  ['rss', 'feed blank author', p => { p.authors.push(' \uFEFF'); }],
  ['rss', 'feed nested author', p => { p.authors = [['A']]; }],
  ['rss', 'feed null categories', p => { p.categories = null; }],
  ['rss', 'feed numeric category', p => { p.categories.push(1); }],
  ['rss', 'feed blank category with RSS metadata', p => { p.categories.push('\u00a0 '); }],
  ['rss', 'feed non-text title', p => { p.title = false; }],
  ['rss', 'feed blank link', p => { p.link = '\t'; }],
  ['rss', 'feed both title and summary absent', p => { p.title = p.summary = null; }],
  ['rss', 'feed absent RSS fallback content', p => { p.content = null; }],
  ['rss', 'feed wrong RSS content type', p => { p.content_type = 'text'; }],
  ['rss', 'feed external RSS body', p => { p.content_url = 'https://example.org/body'; }],
  ['rssAnonymous', 'feed missing link fallback ID', p => { p.link = 'https://example.org/'; }],
  ['rssAnonymous', 'feed anonymous row with update time', p => { p.updated = 'now'; }],
  ['rssHidden', 'feed link with hidden but absent ID', p => { p.target = 'https://example.org/'; }],
  ['rssNoSummary', 'feed missing title and content with unselected summary', p => { p.heading = null; }],
  ['rssRenamed', 'feed remapped authors', p => { p.title = 'A'; }],
  ['rssRenamed', 'feed remapped text', p => { p.authors = []; }],
  ['rssRenamed', 'feed missing remapped field', p => { delete p.labels; }],
  ['rssRenamed', 'feed invalid unselected identity type', p => { p.guid = 1; }],
  ['atom', 'feed inline and external body', p => { p.content = 'text'; p.content_type = 'text'; }],
  ['atom', 'feed external body without update', p => { p.updated = null; }],
  ['atom', 'feed blank update', p => { p.updated = '  '; }],
  ['atomInline', 'feed inline without type', p => { p.content_type = null; }],
  ['atomSparse', 'feed ambiguous remapped body', p => { p.body = 'text'; }],
];
for (const [key, label, mutate] of cases) {
  test('journal rejects inconsistent projection / ' + label, async () => {
    const fixture = fixtures[key];
    fixture.change(mutate);
    await assert.rejects(fixture.export('json'), { code: 'STORAGE_ERROR' });
  });
  test('Python rejects before forwarding / ' + label, async () => {
    const fixture = fixtures[key];
    const result = await fixture.python(fixture.change(mutate));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Invalid record/);
    assert.equal(result.stdout, '');
  });
}

for (const key of ['json', 'alias', 'html', 'feed', 'root', 'post', 'legacy', 'reordered',
  ...Object.keys(feedRules), ...Object.keys(htmlRules)]) {
  test('valid projections round trip / ' + key, async () => {
    const fixture = fixtures[key] ?? fixtures.json;
    const replay = fixture.change(p => {
      if (key === 'legacy') p.length = 1;
      if (key === 'reordered') p.profile = Object.fromEntries(Object.entries(p.profile).reverse());
    });
    const row = replay.find(e => e.type === 'record_committed').data;
    if (key === 'atomTags') assert.deepEqual(row.payload, { terms: [''] });
    if (key === 'htmlDocument') assert.deepEqual(row.payload, { key: '42', label: 'A B', whole: 'A B',
      attr: null, optional: '', missing: null, raw: '  a\t b ' });
    if (key === 'htmlRow') assert.deepEqual(row.payload, { label: 'A B', self: 'A B', key: '42',
      empty: '', text: '', absent: null, child: null });
    const report = await fixture.export('json');
    assert.deepEqual(JSON.parse(await readFile(join(fixture.data_dir, report.path))), [row]);
    const result = await fixture.python(replay);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), row);
  });
}

for (const [prefix, key, corrupt] of [
  ['', 'json', p => { p.raw.profile.id = 'different'; }],
  ['feed ', 'rss', p => { p.authors = 'invalid'; }],
  ['HTML ', 'htmlDocument', p => { p.raw = 0; }],
]) test(prefix + 'all formats reject before publication and cleanup preserves the inconsistent journal', async () => {
  const f = fixtures[key];
  f.change(() => {});
  const previous = await f.export('csv');
  const out = join(f.data_dir, 'exports', f.id), files = await readdir(out);
  const bytes = await readFile(join(f.data_dir, previous.path));
  f.change(corrupt);
  for (const format of ['csv', 'json', 'jsonl']) await assert.rejects(f.export(format), { code: 'STORAGE_ERROR' });
  assert.deepEqual(await readdir(out), files);
  assert.deepEqual(await readFile(join(f.data_dir, previous.path)), bytes);
  const opts = { data_dir: f.data_dir, run_ids: [f.id], retain_days: 0 };
  assert.equal((await planCleanup(opts)).entries.find(e => e.run_id === f.id).reason, 'invalid_journal');
  assert.equal((await executeCleanup(opts)).totals.deleted_runs, 0);
});

for (const [prefix, path, extraction, corrupt] of [
  ['', '/paused', json, p => { p.profile.id = 'changed'; }],
  ['feed ', '/rss', feedRules.rss, p => { p.categories = 'invalid'; }],
  ['HTML ', '/htmlDocument', htmlRules.htmlDocument, p => { p.optional = []; }],
]) test(prefix + 'pause recovery checks projections before log repair or a network request', async () => {
  const f = await run(path, extraction, true);
  const logs = () => Promise.all(['records.jsonl', 'events.jsonl', 'run.sqlite'].map(n => readFile(join(f.dir, n))));
  f.change(corrupt);
  const prior = await logs(), count = hits.length;
  await assert.rejects(Array.fromAsync(resume(f.id, { data_dir: f.data_dir })), { code: 'STORAGE_ERROR' });
  assert.deepEqual(await logs(), prior);
  assert.equal(hits.length, count);
});
