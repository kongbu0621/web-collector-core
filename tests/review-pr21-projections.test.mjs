import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, executeCleanup, exportRun, hash, planCleanup, resume } from '../dist/index.js';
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
const feed = { adapter: 'feed', id_field: 'id', fields: { id: 'title', copy: 'title', tags: 'categories', tags2: 'categories' } };
const hits = [];
let root, base;
const server = createServer((req, res) => {
  hits.push(req.url);
  if (req.url === '/html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<p title="other">A</p><div>B</div>');
  if (req.url === '/feed') return res.writeHead(200, { 'content-type': 'application/rss+xml' })
    .end('<rss version="2.0"><channel><title>T</title><description>D</description><link>https://example.org</link>' +
      '<item><title>A</title><category>one</category><category>two</category></item></channel></rss>');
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
  return { change, python, dir, id, data_dir, export: format => exportRun(id, { data_dir, format }) };
}

const fixtures = {};
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-projections-'));
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  base = 'http://127.0.0.1:' + server.address().port;
  for (const [key, rule] of Object.entries({ json, alias, html, feed, post: json,
    root: { adapter: 'json', required_fields: ['row'], fields: { row: [] } } })) {
    fixtures[key] = await run('/' + key, rule);
  }
});
after(async () => {
  server.closeAllConnections();
  await new Promise(ok => server.close(ok));
  if (root) await rm(root, { recursive: true, force: true });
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
  ['feed', 'explicit title identity', p => { p.copy = 'other'; }],
  ['feed', 'category order', p => { p.tags2.reverse(); }],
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

for (const key of ['json', 'alias', 'html', 'feed', 'root', 'post', 'legacy', 'reordered']) {
  test('valid projections round trip / ' + key, async () => {
    const fixture = fixtures[key] ?? fixtures.json;
    const replay = fixture.change(p => {
      if (key === 'legacy') p.length = 1;
      if (key === 'reordered') p.profile = Object.fromEntries(Object.entries(p.profile).reverse());
    });
    const row = replay.find(e => e.type === 'record_committed').data;
    const report = await fixture.export('json');
    assert.deepEqual(JSON.parse(await readFile(join(fixture.data_dir, report.path))), [row]);
    const result = await fixture.python(replay);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), row);
  });
}

test('all formats reject before publication and cleanup preserves the inconsistent journal', async () => {
  const f = fixtures.json;
  f.change(() => {});
  const previous = await f.export('csv');
  const out = join(f.data_dir, 'exports', f.id), files = await readdir(out);
  const bytes = await readFile(join(f.data_dir, previous.path));
  f.change(p => { p.raw.profile.id = 'different'; });
  for (const format of ['csv', 'json', 'jsonl']) await assert.rejects(f.export(format), { code: 'STORAGE_ERROR' });
  assert.deepEqual(await readdir(out), files);
  assert.deepEqual(await readFile(join(f.data_dir, previous.path)), bytes);
  const opts = { data_dir: f.data_dir, run_ids: [f.id], retain_days: 0 };
  assert.equal((await planCleanup(opts)).entries.find(e => e.run_id === f.id).reason, 'invalid_journal');
  assert.equal((await executeCleanup(opts)).totals.deleted_runs, 0);
});

test('pause recovery checks projections before log repair or a network request', async () => {
  const f = await run('/paused', json, true);
  const logs = () => Promise.all(['records.jsonl', 'events.jsonl', 'run.sqlite'].map(n => readFile(join(f.dir, n))));
  f.change(p => { p.profile.id = 'changed'; });
  const prior = await logs(), count = hits.length;
  await assert.rejects(Array.fromAsync(resume(f.id, { data_dir: f.data_dir })), { code: 'STORAGE_ERROR' });
  assert.deepEqual(await logs(), prior);
  assert.equal(hits.length, count);
});
