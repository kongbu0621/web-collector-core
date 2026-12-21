import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { collect, executeCleanup, exportRun, hash, planCleanup, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { discover } from '../dist/adapters/discover.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const post = (endpoint, id) => source({ respect_robots_txt: false,
  http_request: { method: 'POST', endpoint, json: { id }, read_only: true, idempotent: true } });
const request = url => ({ schema_version: '4', source_id: 'fixture', seed_urls: [url] });

async function setup(t) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'collector-record-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  return { site, data_dir, url: site.base + '/ok' };
}

for (const token of ['9007199254740993', '-9223372036854775809', '0.10000000000000001', '1e-400']) {
  test('CLI refuses to round a POST field before dispatch ' + token, async t => {
    const { site, data_dir, url } = await setup(t);
    const path = join(data_dir, 'input.json');
    await writeFile(path, JSON.stringify(post(url, 'TOKEN')).replace('"TOKEN"', token));
    const req = join(data_dir, 'request.json');
    await writeFile(req, JSON.stringify(request(url)));
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'collect', '--source', path, '--request', req,
      '--data-dir', data_dir]), e => e.code === 2 && JSON.parse(e.stdout).error.code === 'CONFIG_INVALID');
    assert.deepEqual(site.hits, []);
    assert.deepEqual((await readdir(data_dir)).sort(), ['input.json', 'request.json']);
  });
}

test('CLI retention rejects underflow to zero while accepting equivalent integral decimal spellings', async t => {
  const { data_dir } = await setup(t);
  const path = join(data_dir, 'config.json');
  const validate = async token => {
    await writeFile(path, JSON.stringify(source({ retention: { retain_days: 'TOKEN' } })).replace('"TOKEN"', token));
    return promisify(execFile)(process.execPath, [cli, 'validate', '--source', path]);
  };
  assert.equal(JSON.parse((await validate('1.200e1')).stdout).valid, true);
  await assert.rejects(validate('1e-999'), { code: 2 });
});

test('SDK rejects unsafe numeric IDs before request hashing or creating the run', async t => {
  const { site, data_dir, url } = await setup(t);
  assert.equal(validateConfig(post(url, '9007199254740993')).http_request.json.id, '9007199254740993');
  assert.equal(validateConfig(post(url, Number.MAX_SAFE_INTEGER)).http_request.json.id, Number.MAX_SAFE_INTEGER);
  await assert.rejects(Array.fromAsync(collect(request(url), { data_dir, source: post(url, 2 ** 53) })), { code: 'CONFIG_INVALID' });
  assert.deepEqual(site.hits, []);
  assert.deepEqual(await readdir(data_dir), []);
});

test('nested plugin options cannot silently freeze an unsafe integer', () => {
  const config = source({ extraction: { adapter: 'plugin', id: 'local', version: '1', options: { rows: [{ n: -(2 ** 53) }] } } });
  assert.throws(() => validateConfig(config), { code: 'CONFIG_INVALID' });
});

test('JSON numeric tokens survive rounding into a safe integer, short decimal or zero', () => {
  const config = validateConfig(source({
    extraction: { adapter: 'json', fields: { id: ['id'], values: ['values'] }, id_field: 'id', required_fields: ['id'] },
    discovery: { json_cursor: { path: ['id'], parameter: 'after' } }
  }));
  const page = { url: 'http://127.0.0.1/items', media_type: 'application/json',
    text: '{"id":9007199254740991.1,"values":[0.10000000000000001,-1e-999,0.0100e2,0.12,-1.5,1e-7,0.0]}' };
  const [record] = extract(page, config, crypto.randomUUID());
  assert.equal(record.source_record_id, '9007199254740991.1');
  assert.deepEqual(record.payload.values, ['0.10000000000000001', '-1e-999', 1, 0.12, -1.5, 1e-7, 0]);
  assert.equal(record.content_hash, hash(record.payload));
  assert.equal(discover(page, config).urls[0].url, page.url + '?after=9007199254740991.1');
});

for (const extra of [{ limits: { max_total_attempts: 1 } }, { max_total_attempts: 1 }, { pauseSignal: AbortSignal.abort() }]) {
  test('collect rejects a misplaced option ' + Object.keys(extra)[0] + ' before starting', async t => {
    const { site, data_dir, url } = await setup(t);
    await assert.rejects(Array.fromAsync(collect(request(url), {
      data_dir, source: source({ respect_robots_txt: false }), ...extra
    })), { code: 'CONFIG_INVALID' });
    assert.deepEqual(await readdir(data_dir), []);
    assert.deepEqual(site.hits, []);
  });
}

test('resume rejects an attempt to override the frozen budget via options', async t => {
  const { site, data_dir, url } = await setup(t);
  const events = await Array.fromAsync(collect(request(url), { data_dir, source: source(), pause_signal: AbortSignal.abort() }));
  await assert.rejects(Array.fromAsync(resume(events[0].run_id, { data_dir, limits: { max_pages: 1 } })), { code: 'CONFIG_INVALID' });
  assert.deepEqual(site.hits, []);
});

async function journal(t, { interrupt = false, withId = false } = {}) {
  const { site, data_dir, url } = await setup(t);
  if (interrupt) {
    const original = RunStore.prototype.commitPage;
    t.mock.method(RunStore.prototype, 'commitPage', async function (...args) {
      await original.apply(this, args);
      throw new Error('Simulated stop between page commit and acknowledgement');
    });
  }
  const config = source({ respect_robots_txt: false });
  if (withId) config.extraction.id_field = 'title';
  let id;
  const run = async () => {
    for await (const event of collect(request(url), { data_dir, source: config })) id = event.run_id;
  };
  if (interrupt) await assert.rejects(run(), { code: 'STORAGE_ERROR' });
  else await run();
  const dir = join(data_dir, 'runs', id);
  const edit = change => {
    const db = new DatabaseSync(join(dir, 'run.sqlite'));
    try {
      assert.equal(db.prepare('SELECT acknowledged FROM records').get().acknowledged, interrupt ? 0 : 1);
      change(db);
    } finally { db.close(); }
  };
  return { data_dir, site, dir, id, edit };
}

const pendingFaults = {
  'lost unacknowledged record': 'DELETE FROM records',
  'record row moved to another position': 'UPDATE records SET id=2',
  'lost final record sequence': "UPDATE sqlite_sequence SET seq=0 WHERE name='records'",
  'invented implicit source ID': "UPDATE records SET json=json_set(json,'$.source_record_id','changed')",
  'unrelated response URL': "UPDATE records SET json=json_set(json,'$.url','http://127.0.0.1/other')",
  'false empty validation': "UPDATE jobs SET result=json_set(result,'$.validation','valid_empty')",
  'inconsistent page size': "UPDATE jobs SET result=json_set(result,'$.record_count',2)",
  'false zero record count': "UPDATE jobs SET result=json_set(result,'$.record_count',0)"
};
for (const [name, sql] of Object.entries(pendingFaults)) {
  test('interrupted page refuses ' + name + ' before delivery', async t => {
    const { data_dir, id, site, edit, dir } = await journal(t, { interrupt: true });
    const path = join(dir, 'events.jsonl'), original = await readFile(path);
    edit(db => assert.equal(db.prepare(sql).run().changes, 1));
    const events = [];
    await assert.rejects(async () => {
      for await (const event of resume(id, { data_dir })) events.push(event);
    }, { code: 'STORAGE_ERROR' });
    assert.deepEqual(events, []);
    assert.equal(site.hits.length, 1);
    assert.deepEqual(await readFile(path), original);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  });
}

const committedFaults = {
  'impossible URL position': [false, r => { r.record_key = hash([r.source_id, 'url-position', r.url, 1]); }],
  'wrong key for the configured ID': [true, r => { r.record_key = hash([r.source_id, 'id', 'other']); }],
  'ID and key disagree with the payload': [true, r => {
    r.source_record_id = 'other';
    r.record_key = hash([r.source_id, 'id', r.source_record_id]);
  }],
  'missing required value with recomputed hash': [false, r => {
    r.payload.title = ' ';
    r.content_hash = hash(r.payload);
  }]
};
for (const [name, [withId, change]] of Object.entries(committedFaults)) {
  test('matching record and event still reject ' + name, async t => {
    const { data_dir, id, edit, dir } = await journal(t, { withId });
    edit(db => {
      const row = db.prepare("SELECT seq,json FROM events WHERE json_extract(json,'$.type')='record_committed'").get();
      const event = JSON.parse(row.json), record = event.data;
      change(record);
      db.prepare('UPDATE records SET json=?,record_key=?,content_hash=?').run(JSON.stringify(record), record.record_key, record.content_hash);
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), row.seq);
    });
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    const selection = { data_dir, run_ids: [id], retain_days: 0 };
    assert.equal((await planCleanup(selection)).entries.find(row => row.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
    assert.ok((await readdir(dir)).includes('run.sqlite'));
  });
}
