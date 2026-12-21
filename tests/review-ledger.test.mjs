import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, executeCleanup, exportRun, planCleanup, resume } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, pause) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-ledger-'));
  const site = await fixture(), stop = new AbortController();
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const options = { source: source({ respect_robots_txt: false }), data_dir, pause_signal: stop.signal };
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
  const events = [];
  for await (const e of collect(request, options)) {
    events.push(e);
    if (pause && e.type === 'record_committed') stop.abort();
  }
  const id = events[0].run_id, dir = join(data_dir, 'runs', id);
  assert.equal(events.at(-1).type, pause ? 'run_paused' : 'run_finished');
  assert.equal(events.at(-1).data.counts.records, 1);
  function edit(sql) {
    const db = new DatabaseSync(join(dir, 'run.sqlite'));
    try { db.exec(sql); } finally { db.close(); }
  }
  return { data_dir, id, dir, edit, events, site };
}

const resumeFaults = {
  'record acknowledgement removed': 'UPDATE records SET acknowledged=0',
  'page acknowledgement removed': 'UPDATE jobs SET reported=0',
  'saved elapsed time differs': "UPDATE meta SET value=CAST(value AS INTEGER)+1000 WHERE key='elapsed_ms'",
  'paused time differs': "UPDATE meta SET value='999' WHERE key='paused_ms'",
  'last attempt switched to another request': "UPDATE jobs SET last_attempt=json_set(last_attempt,'$.data.request_id','other')",
  'committed page attributed to another request': "UPDATE jobs SET result=json_set(result,'$.request_id','other')",
  'record event for another source': "UPDATE events SET json=json_set(json,'$.data.source_id','other') WHERE json_extract(json,'$.type')='record_committed'"
};
for (const [name, sql] of Object.entries(resumeFaults)) test('no recovery output when ' + name, async t => {
  const { data_dir, id, dir, edit, site } = await setup(t, true);
  const path = join(dir, 'events.jsonl'), existing = await readFile(path);
  edit(sql);
  const output = [];
  await assert.rejects(async () => {
    for await (const event of resume(id, { data_dir })) output.push(event);
  }, { code: 'STORAGE_ERROR' });
  assert.deepEqual(output, []);
  assert.equal(site.hits.length, 1);
  assert.deepEqual(await readFile(path), existing);
});

const frozenFaults = {
  'changed completion time': "UPDATE meta SET value=json_set(value,'$.finished_at','2001-01-01T00:00:00.000Z') WHERE key='lifecycle'",
  'changed coverage': "UPDATE meta SET value=json_set(value,'$.coverage','capped') WHERE key='lifecycle'",
  'changed terminal output path': "UPDATE events SET json=json_set(json,'$.data.output.records','different') WHERE seq=(SELECT MAX(seq) FROM events)",
  'changed record identity with an intact payload hash': "UPDATE records SET json=json_set(json,'$.source_record_id','unexpected')",
  'different page URL in the event': "UPDATE events SET json=json_set(json,'$.data.url','http://127.0.0.1/other') WHERE json_extract(json,'$.type')='page_result'",
  'wrong attempt ordinal': "UPDATE events SET json=json_set(json,'$.data.attempt_count',9) WHERE json_extract(json,'$.type')='attempt_started'",
  'wrong result sequence': "UPDATE events SET json=json_set(json,'$.seq',99) WHERE json_extract(json,'$.type')='attempt_result'"
};
for (const [name, sql] of Object.entries(frozenFaults)) test('export and cleanup both reject ' + name, async t => {
  const { data_dir, id, dir, edit } = await setup(t, false);
  edit(sql);
  const selection = { data_dir, run_ids: [id], retain_days: 0 };
  await assert.rejects(exportRun(id, { data_dir, format: 'jsonl' }), { code: 'STORAGE_ERROR' });
  assert.ok(!(await readdir(data_dir)).includes('exports'));
  assert.equal((await planCleanup(selection)).entries.find(e => e.run_id === id).reason, 'invalid_journal');
  assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
  assert.ok((await readdir(dir)).includes('run.sqlite'));
});

test('Python resume rejects a suffix without a recovery boundary before printing records', async t => {
  const { data_dir, id, events } = await setup(t, false);
  const fake = join(data_dir, 'simulated.mjs');
  const consumer = fileURLToPath(new URL('../examples/python-consumer.py', import.meta.url));
  const invoke = async rows => {
    await writeFile(fake, 'for(const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row));');
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      [consumer, '--cli', fake, '--data-dir', data_dir, '--run-id', id], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    return result;
  };
  assert.equal((await invoke(events)).status, 0);
  const truncated = await invoke(events.slice(events.findIndex(e => e.type === 'record_committed')));
  assert.notEqual(truncated.status, 0);
  assert.equal(truncated.stdout, '');
});
