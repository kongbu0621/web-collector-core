import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sdk from '../dist/index.js';
import { source } from './fixture.mjs';

const invalid = { code: 'CONFIG_INVALID' };
const storage = { code: 'STORAGE_ERROR' };
const hits = [];
let base;
const server = createServer((req, res) => {
  req.resume();
  hits.push([req.method, req.url]);
  if (req.url === '/pause' && hits.length === 1) return res.writeHead(429, { 'retry-after': '0' }).end();
  if (req.url === '/missing') return res.writeHead(200).end();
  res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '0', 'last-modified': 'Tue, 10 Sep 2024 10:00:00 GMT' }).end();
});
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

function head(patch = {}) {
  return source({ respect_robots_txt: false, http_request: { method: 'HEAD' },
    extraction: { adapter: 'json', fields: { ok: ['status'] }, required_fields: ['ok'], ...patch },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
}
function request(path = '/item', source_id = 'fixture') {
  return { schema_version: '4', source_id, seed_urls: [base + path] };
}
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'head-mapping-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const extra = path => ({ fields: { ok: ['status'], other: path } });
const required = path => ({ ...extra(path), required_fields: ['ok', 'other'] });
const identity = path => ({ ...extra(path), id_field: 'other' });

for (const name of ['status', 'content_type', 'content_length', 'last_modified', 'unknown']) {
  test('S5.2 HEAD mapping rejects records_path / ' + name, () => {
    assert.throws(() => sdk.validateConfig(head({ records_path: [name] })), invalid);
  });
}
for (const path of [['unknown'], ['Status'], ['content_length', 'length'], ['status', 'nested'], ['toString']]) {
  for (const [role, patch] of [['required', required(path)], ['ID', identity(path)]]) {
    test('S5.2 HEAD mapping rejects ' + role + ' / ' + path.join('.'), () => {
      assert.throws(() => sdk.validateConfig(head(patch)), invalid);
    });
  }
}
test('S5.2 HEAD mapping rejects the whole metadata object as a required ID', () => {
  assert.throws(() => sdk.validateConfig(head({ ...required([]), id_field: 'other' })), invalid);
});

for (const [label, patch] of [['record', { records_path: ['status'] }], ['required', required(['bad'])], ['ID', identity([])]]) {
  test('S5.2 HEAD mapping rejects ' + label + ' before single and batch dispatch', async t => {
    const data_dir = await directory(t);
    const bad = { source: head(patch), request: request() };
    await assert.rejects(Array.fromAsync(sdk.collect(bad.request, { data_dir, source: bad.source })), invalid);
    const first = { source: { ...head(), source_id: 'first' }, request: request('/item', 'first') };
    await assert.rejects(Array.fromAsync(sdk.collectMany([first, bad], { data_dir })), invalid);
    assert.deepEqual(hits, []);
    assert.deepEqual(await readdir(data_dir), []);
  });

  test('S5.2 HEAD mapping rejects ' + label + ' claiming a successful page', async t => {
    const data_dir = await directory(t);
    const events = await Array.fromAsync(sdk.collect(request(), { data_dir, source: head(extra([])) }));
    assert.equal(events.at(-1).data.status, 'success');
    const id = events[0].run_id;
    const file = join(data_dir, 'runs', id, 'run.sqlite');
    const db = new DatabaseSync(file);
    try {
      // Keep the configuration digest and start event consistent with one another.
      const config = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='config'").get().value);
      const { source, request, source_adapter } = config;
      Object.assign(source.extraction, patch);
      config.config_hash = sdk.hash({ source, request, source_adapter });
      db.prepare("UPDATE meta SET value=? WHERE key='config'").run(JSON.stringify(config));
      const start = events[0];
      start.data.config_hash = config.config_hash;
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(start), start.seq);
    } finally { db.close(); }
    const original = await readFile(file);
    await assert.rejects(sdk.readRun(id, { data_dir }), storage);
    await assert.rejects(sdk.exportRun(id, { data_dir, format: 'json' }), storage);
    assert.deepEqual(await readFile(file), original);
    assert.deepEqual(hits, [['HEAD', '/item']]);
  });
}

test('S5.2 HEAD mapping rejects an invalid replacement before resuming a valid run', async t => {
  const data_dir = await directory(t);
  const events = await Array.fromAsync(sdk.collect(request('/pause'), { data_dir, source: head() }));
  const id = events[0].run_id;
  assert.equal(events.at(-1).type, 'run_paused');
  await assert.rejects(Array.fromAsync(sdk.resume(id, { data_dir, source: head(identity([])) })), invalid);
  assert.deepEqual(await sdk.readRun(id, { data_dir }), events.at(-1).data);
  assert.equal(hits.length, 1);
  const resumed = await Array.fromAsync(sdk.resume(id, { data_dir, source: head() }));
  assert.equal(resumed.at(-1).data.status, 'success');
  assert.deepEqual(hits, [['HEAD', '/pause'], ['HEAD', '/pause']]);
});

for (const [name, value] of [['status', 200], ['content_length', '0'], ['content_type', 'text/plain'], ['last_modified', 'Tue, 10 Sep 2024 10:00:00 GMT']]) {
  test('S5.2 HEAD mapping accepts scalar alias as ID / ' + name, async t => {
    const data_dir = await directory(t);
    const config = head({ records_path: [], fields: { toString: [name], all: [], unused: ['unknown'], deep: [name, 'child'] },
      required_fields: ['all', 'toString'], id_field: 'toString' });
    const events = await Array.fromAsync(sdk.collect(request(), { data_dir, source: config }));
    const row = events.find(e => e.type === 'record_committed').data;
    assert.equal(row.source_record_id, String(value));
    assert.equal(row.payload.toString, value);
    assert.equal(row.payload.all[name], value);
    assert.equal(row.payload.unused, null);
    assert.equal(row.payload.deep, null);
    const report = await sdk.exportRun(events[0].run_id, { data_dir, format: 'json' });
    assert.equal(report.records, 1);
  });
}
test('S5.2 HEAD mapping accepts a required header that may be absent at runtime', async t => {
  const data_dir = await directory(t);
  const events = await Array.fromAsync(sdk.collect(request('/missing'), { data_dir, source: head(required(['last_modified'])) }));
  assert.equal(events.find(e => e.type === 'page_result').data.error.code, 'CONTENT_INVALID');
  assert.deepEqual(await sdk.readRun(events[0].run_id, { data_dir }), events.at(-1).data);
  assert.deepEqual(hits, [['HEAD', '/missing']]);
});
for (const method of ['GET', 'POST']) {
  test('S5.2 HEAD mapping accepts nested JSON for ' + method, () => {
    const raw = head({ records_path: ['items'], fields: { ok: ['object', 'id'] }, id_field: 'ok' });
    raw.http_request = method === 'GET' ? { method } :
      { method, endpoint: base + '/item', read_only: true, idempotent: true, json: {} };
    assert.deepEqual(sdk.validateConfig(raw).extraction.records_path, ['items']);
  });
}
