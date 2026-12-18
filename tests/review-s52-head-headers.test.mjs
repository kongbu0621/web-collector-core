import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, exportRun, hash, planCleanup, readRun, recordSchema, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
const timestamp = 'Mon, 14 Dec 2026 08:00:00 GMT';
let base;
const site = createServer((req, res) => {
  hits.push(req.method + ' ' + req.url);
  req.resume();
  if (req.url.startsWith('/from')) return res.writeHead(302, { location: '/change' }).end();
  if (req.url === '/change') {
    const second = hits.filter(hit => hit === 'HEAD /change').length === 2;
    return res.writeHead(200, { 'content-length': second ? '42' : '41' }).end();
  }
  if (req.url === '/missing') return res.writeHead(200).end();
  if (req.url === '/zero') return res.writeHead(200, { 'content-length': '0' }).end();
  res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '41', 'last-modified': timestamp }).end();
});
before(async () => {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + site.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  site.closeAllConnections();
  await new Promise(resolve => site.close(resolve));
});

async function setup(t, fields, path = '/item') {
  const data_dir = await mkdtemp(join(tmpdir(), 'head-headers-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [base + path] };
  const options = { data_dir, source: source({ respect_robots_txt: false, http_request: { method: 'HEAD' },
    extraction: { adapter: 'json', fields, required_fields: [Object.keys(fields)[0]] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } }) };
  const events = [];
  const drain = async () => { for await (const event of collect(request, options)) events.push(event); };
  return { events, drain, options, data_dir };
}

// Keep the record hash, index and delivered event in sync. Only the frozen
// field mapping witnesses the inconsistent projection.
function changeRecord(file, event, change) {
  const db = new DatabaseSync(file);
  try {
    const data = JSON.parse(db.prepare('SELECT json FROM records').get().json);
    change(data.payload);
    data.content_hash = hash(data.payload);
    recordSchema.parse(data);
    assert.equal(db.prepare('UPDATE records SET json=?,content_hash=? WHERE record_key=?')
      .run(JSON.stringify(data), data.content_hash, data.record_key).changes, 1);
    if (event) assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?')
      .run(JSON.stringify({ ...event, data }), event.seq).changes, 1);
  } finally { db.close(); }
}

const aliases = { bytes: ['content_length'], size: ['content_length'] };
const whole = { info: [], stamp: ['last_modified'] };
for (const [label, fields, change] of [
  ['different lengths', aliases, p => { p.size = '42'; }],
  ['missing alias', aliases, p => { delete p.size; }],
  ['unmapped alias', aliases, p => { p.unused = null; }],
  ['replaced alias', { ok: ['status'], other: ['unknown'] }, p => { delete p.other; p.unused = null; }],
  ['numeric length', { bytes: ['content_length'] }, p => { p.bytes = 41; }],
  ['structured type', { mime: ['content_type'] }, p => { p.mime = ['text/plain']; }],
  ['unknown path', { ok: ['status'], other: ['unknown'] }, p => { p.other = 'not returned'; }],
  ['path below scalar', { ok: ['status'], other: ['content_length', '0'] }, p => { p.other = '4'; }],
  ['absent date', whole, p => { p.stamp = null; }],
  ['extra metadata', whole, p => { p.info.other = 'unexpected'; }],
  ['missing metadata', whole, p => { delete p.info.content_type; }],
  ['two objects', { one: [], two: [] }, p => { p.two.last_modified = 'different'; }],
  ['alias before object', { type: ['content_type'], info: [] }, p => { p.info.content_type = null; }]
]) test('S5.2 HEAD rejects inconsistent header projection / ' + label, async t => {
  const { data_dir, events, drain } = await setup(t, fields);
  await drain();
  const id = events[0].run_id, file = join(data_dir, 'runs', id, 'run.sqlite');
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
  changeRecord(file, events.find(e => e.type === 'record_committed'), change);
  const before = await readFile(file);
  // Summary reads do not scan record bodies.
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
  const entry = (await planCleanup({ data_dir, retain_days: 0 })).entries.find(e => e.run_id === id);
  assert.equal(entry.decision, 'protected');
  assert.equal(entry.reason, 'invalid_journal');
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual(hits, ['HEAD /item']);
});

for (const stop of ['record_committed', 'page_result']) {
  test('S5.2 HEAD checks headers on resume before ' + stop, async t => {
    const { events, drain, options } = await setup(t, aliases);
    const append = RunStore.prototype.appendEvent;
    const hook = t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if (event.type === stop) throw new CollectorError('STORAGE_ERROR', 'storage', 'Interrupted.');
      return append.call(this, event, ...args);
    });
    await assert.rejects(drain(), storage);
    hook.mock.restore();
    const id = events[0].run_id, file = join(options.data_dir, 'runs', id, 'run.sqlite');
    changeRecord(file, events.find(e => e.type === 'record_committed'), p => { p.size = '42'; });
    const before = await readFile(file);
    await assert.rejects(resume(id, options).next(), storage);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(hits, ['HEAD /item']);
  });
}

for (const [label, change] of [
  ['null alias', p => { p.stamp = null; }],
  ['wrong type', p => { p.info.content_length = 41; }],
  ['missing member', p => { delete p.info.last_modified; }]
]) test('S5.2 HEAD rolls back an invalid header before delivery / ' + label, async t => {
  const { events, drain, options } = await setup(t, whole);
  const commit = RunStore.prototype.commitPage;
  const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, rows, ...args) {
    change(rows[0].payload);
    rows[0].content_hash = hash(rows[0].payload);
    return commit.call(this, page, rows, ...args);
  });
  await assert.rejects(drain(), storage);
  hook.mock.restore();
  const id = events[0].run_id;
  assert.equal(events.at(-1).type, 'attempt_result');
  assert.equal((await readRun(id, options)).counts.records, 0);
  const restored = await Array.fromAsync(resume(id, options));
  assert.equal(restored.at(-1).data.status, 'success');
  assert.equal(restored.at(-1).data.counts.records, 1);
});

for (const [path, fields, expected] of [
  ['/item', aliases, { bytes: '41', size: '41' }],
  ['/item', { status: ['content_type'], toString: ['last_modified'] }, { status: 'text/plain', toString: timestamp }],
  ['/zero', { ok: ['status'], size: ['content_length'], other: ['content_length', '0'] }, { ok: 200, size: '0', other: null }],
  ['/missing', whole, { info: { status: 200, content_type: null, content_length: null, last_modified: null }, stamp: null }]
]) test('S5.2 HEAD retains valid headers ' + path + ' ' + Object.keys(fields)[0], async t => {
  const { data_dir, events, drain } = await setup(t, fields, path);
  await drain();
  const report = await exportRun(events[0].run_id, { data_dir, format: 'json' });
  const rows = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
  assert.deepEqual(rows.map(r => r.payload), [expected]);
});

test('S5.2 HEAD retains valid headers across changes and reuse at one URL', async t => {
  const { events, options, data_dir } = await setup(t, { ...aliases, info: [] });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [1, 2, 3].map(i => base + '/from' + i) };
  for await (const event of collect(request, options)) events.push(event);
  const id = events[0].run_id;
  assert.equal(events.at(-1).data.status, 'success');
  assert.deepEqual(events.filter(e => e.type === 'page_result').map(e => e.data.record_count), [1, 1, 1]);
  const report = await exportRun(id, { data_dir, format: 'json' });
  const rows = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
  assert.deepEqual(rows.map(({ payload: p }) => [p.bytes, p.size, p.info.content_length]),
    [['41', '41', '41'], ['42', '42', '42']]);
});
