import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, collectMany, exportRun, hash, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { discover } from '../dist/adapters/discover.js';
import { makeRecords } from '../dist/adapters/records.js';
import { source } from './fixture.mjs';

const config = validateConfig(source({
  respect_robots_txt: false,
  limits: { min_interval_ms: 0, http_timeout_ms: 3000, run_timeout_ms: 30000 },
  extraction: { adapter: 'json', records_path: ['items'], fields: { id: ['id'], data: ['data'] },
    required_fields: ['id'], id_field: 'id' },
  discovery: { json_cursor: { path: ['cursor'], parameter: 'cursor' }, json_links_path: ['links'], include_path_prefixes: ['/items'] }
}));
const page = text => ({ url: 'http://127.0.0.1/items', media_type: 'application/json', text });
const rows = text => extract(page(text), config, crypto.randomUUID());
const ids = ['9007199254740992', '9007199254740993'];

test('adjacent 64-bit IDs stay distinct on a single page and match their quoted forms', () => {
  const records = rows('{"items":[{"id":9007199254740992},{"id":9007199254740993}]}');
  assert.deepEqual(records.map(r => r.source_record_id), ids);
  assert.notEqual(records[0].record_key, records[1].record_key);
  assert.notEqual(records[0].content_hash, records[1].content_hash);
  const quoted = rows(JSON.stringify({ items: ids.map(id => ({ id })) }));
  assert.deepEqual(records.map(r => r.record_key), quoted.map(r => r.record_key));
  assert.throws(() => rows('{"items":[{"id":9007199254740993},{"id":"9007199254740993"}]}'), { code: 'CONTENT_INVALID' });
});

test('large nested JSON values keep their tokens without changing normal numeric payloads', () => {
  const [row] = rows('{"items":[{"id":0,"data":[1.5,9007199254740991,-9007199254740991,{"n":-9223372036854775808},18446744073709551615,9.007199254740993e15]}]}');
  const payload = { id: 0, data: [1.5, 9007199254740991, -9007199254740991, { n: '-9223372036854775808' },
    '18446744073709551615', '9.007199254740993e15'] };
  assert.deepEqual(row.payload, payload);
  assert.equal(row.content_hash, hash(payload));
  assert.throws(() => rows('{"items":[{"id":1e400}]}'), { code: 'PARSE_ERROR' });
});

test('exact cursor handling never promotes a numeric link or next URL to a string', () => {
  const input = page('{"cursor":-9007199254740993,"links":[9007199254740993,"/items/ok"]}');
  const result = discover(input, config);
  assert.deepEqual(result.urls.map(x => x.url), [input.url + '?cursor=-9007199254740993', input.url + '/ok']);
  assert.equal(result.stats.invalid_urls, 1);
  assert.throws(() => discover(input, { ...config, discovery: { json_next_path: ['cursor'] } }), { code: 'CONTENT_INVALID' });
});

test('a plugin cannot submit a rounded numeric identity as an exact source ID', () => {
  const record = id => makeRecords(page('').url, config, crypto.randomUUID(), [{ id }], [id]);
  assert.throws(() => record(2 ** 53), { code: 'CONTENT_INVALID' });
  assert.equal(record('9007199254740993')[0].source_record_id, ids[1]);
  assert.equal(record(42)[0].source_record_id, '42');
});

async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-precision-')), hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const first = req.url === '/items';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"items":[{"id":' + (first ? ids[0] : ids[1]) + '}],"links":[],"cursor":' + (first ? ids[1] : 'null') + '}');
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(data_dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:' + server.address().port + '/items'] };
  return { request, hits, data_dir };
}

async function paused(t, afterPage) {
  const context = await setup(t);
  const pause = new AbortController();
  if (!afterPage) pause.abort();
  let last;
  for await (const event of collect(context.request, { data_dir: context.data_dir, source: config, pause_signal: pause.signal })) {
    if (event.type === 'record_committed') pause.abort();
    last = event;
  }
  assert.equal(last.type, 'run_paused');
  assert.equal(last.data.counts.pending_pages, 1);
  const dir = join(context.data_dir, 'runs', last.run_id);
  return { ...context, id: last.run_id, dir };
}

test('exact IDs survive cursor pagination, pause, recovery, deduplication and export', async t => {
  const { data_dir, id, hits } = await paused(t, true);
  const events = await Array.fromAsync(resume(id, { data_dir }));
  assert.deepEqual(hits, ['/items', '/items?cursor=' + ids[1]]);
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal(events.at(-1).data.counts.records, 2);
  for (const format of ['json', 'jsonl', 'csv']) {
    const report = await exportRun(id, { data_dir, format });
    const text = await readFile(join(data_dir, report.path), 'utf8');
    if (format === 'csv') {
      for (const key of ids) assert.ok(text.includes('"' + key + '"'));
    } else {
      const records = format === 'json' ? JSON.parse(text) : text.trim().split('\n').map(JSON.parse);
      assert.deepEqual(records.map(r => r.payload.id), ids);
      assert.deepEqual(records.map(r => r.source_record_id), ids);
    }
  }
});

const corruptions = {
  'changed seed depth': [false, 'UPDATE jobs SET depth=1'],
  'empty seed chain': [false, "UPDATE jobs SET pagination_chain='[]'"],
  'null seed chain': [false, "UPDATE jobs SET pagination_chain='null'"],
  'repeated ancestor': [true, "UPDATE jobs SET pagination_chain=json_insert(pagination_chain,'$[#]',id) WHERE position=1"],
  'unrelated ancestor': [true, "UPDATE jobs SET pagination_chain=json_array(lower(hex(zeroblob(32))),id) WHERE position=1"],
  'changed pagination depth': [true, 'UPDATE jobs SET depth=1 WHERE position=1'],
  'fractional depth': [true, 'UPDATE jobs SET depth=0.5 WHERE position=1'],
  'missing pagination ancestor': [true, 'UPDATE jobs SET pagination_chain=json_array(id) WHERE position=1']
};
for (const [label, [afterPage, sql]] of Object.entries(corruptions)) {
  test('reject ' + label + ' before recovery or export', async t => {
    const { data_dir, id, hits, dir } = await paused(t, afterPage);
    const path = join(dir, 'events.jsonl'), original = await readFile(path);
    const db = new DatabaseSync(join(dir, 'run.sqlite'));
    try { assert.equal(db.prepare(sql).run().changes, 1); } finally { db.close(); }
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    assert.deepEqual(hits, afterPage ? ['/items'] : []);
    assert.deepEqual(await readFile(path), original);
  });
}

test('a valid request key cannot authorize discovery outside the frozen path prefix', async t => {
  const { id, data_dir, dir, request, hits } = await paused(t, true);
  const url = new URL('/other', request.seed_urls[0]).href;
  const key = hash([config.source_id, 'GET', url]);
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    db.prepare("UPDATE jobs SET id=?,url=?,pagination_chain=json_set(pagination_chain,'$[1]',?) WHERE position=1").run(key, url, key);
  } finally { db.close(); }
  await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
  assert.deepEqual(hits, ['/items']);
});

test('a running journal cannot silently drop an enqueued page after a crash', async t => {
  const { id, data_dir, dir, hits } = await paused(t, true);
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    db.exec(`DELETE FROM events WHERE seq=(SELECT MAX(seq) FROM events);
      UPDATE meta SET value='{"lifecycle_state":"running","status":null,"stop_reason":"running","coverage":"unknown","resumable":true,"finished_at":null}' WHERE key='lifecycle';
      DELETE FROM meta WHERE key='paused_at';
      DELETE FROM jobs WHERE position=1;`);
  } finally { db.close(); }
  await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
  assert.deepEqual(hits, ['/items']);
});

test('batch processes the bounded array even when its iterator hides the only job', async t => {
  const { data_dir, request } = await setup(t);
  const jobs = [{ source: config, request }];
  jobs[Symbol.iterator] = function* () {};
  const events = await Array.fromAsync(collectMany(jobs, { data_dir, pause_signal: AbortSignal.abort() }));
  assert.deepEqual(events.map(item => item.event.type), ['run_started', 'run_paused']);
});

for (const [key, value] of [['signal', false], ['pause_signal', null], ['signal', {}]]) {
  test('invalid ' + key + '=' + JSON.stringify(value) + ' fails before collection or batch creation', async t => {
    const { data_dir, request, hits } = await setup(t);
    const options = { data_dir, [key]: value };
    await assert.rejects(Array.fromAsync(collectMany([{ source: config, request }], options)), { code: 'CONFIG_INVALID' });
    await assert.rejects(Array.fromAsync(collect(request, { ...options, source: config })), { code: 'CONFIG_INVALID' });
    assert.deepEqual(await readdir(data_dir), []);
    assert.deepEqual(hits, []);
  });
}

test('invalid pause signal cannot start recovery', async t => {
  const { id, data_dir, hits } = await paused(t, false);
  await assert.rejects(Array.fromAsync(resume(id, { data_dir, pause_signal: {} })), { code: 'CONFIG_INVALID' });
  assert.deepEqual(hits, []);
});
