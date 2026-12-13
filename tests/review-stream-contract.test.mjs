import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { collect, collectMany, exportRun, planCleanup, readRun, resume, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { Admission } from '../dist/core/admission.js';
import { decideRun } from '../dist/core/run-decision.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const config = source({ respect_robots_txt: false });
const json = validateConfig(source({
  extraction: { adapter: 'json', records_path: ['items'], fields: { id: ['id'] }, required_fields: ['id'] },
  discovery: { json_cursor: { path: ['next'], parameter: 'cursor' } }
}));
const base = 'http://127.0.0.1/items?';
function next(query, value) {
  return discover({ url: base + query, text: JSON.stringify({ next: value }) }, json).urls[0].url;
}

for (const [query, value, expected] of [
  ['flag&x=1&&x=2&q=a%20b&', 0, 'flag&x=1&&x=2&q=a%20b&&cursor=0'],
  ['%63ursor=0&path=%2f~&cursor=1', 'a+b &😀', 'cursor=a%2Bb+%26%F0%9F%98%80&path=%2f~'],
  ['?tag=1&bad%zz=&cursor=old', 'next', '?tag=1&bad%zz=&cursor=next'],
  ['flag&cursor=%30', 0, 'flag&cursor=%30']
]) test('cursor pagination preserves request identity for ' + query, () => {
  assert.equal(next(query, value), base + expected);
  assert.equal(next(expected, value), base + expected);
});

test('cursor rejects an unpaired surrogate instead of requesting a different value', () => {
  assert.throws(() => next('page=1', '\ud800'), { code: 'CONTENT_INVALID' });
  assert.equal(next('', '\ufffd'), base + 'cursor=%EF%BF%BD');
});

async function setup(t, path = '/ok') {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'collector-stream-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
  return { site, data_dir, request };
}
async function journal(t, pause = false, path) {
  const { data_dir, request, site } = await setup(t, path);
  const events = await Array.fromAsync(collect(request, { source: config, data_dir,
    pause_signal: pause ? AbortSignal.abort() : undefined }));
  const id = events[0].run_id, directory = join(data_dir, 'runs', id);
  const edit = sql => {
    const db = new DatabaseSync(join(directory, 'run.sqlite'));
    try { db.exec(sql); } finally { db.close(); }
  };
  return { data_dir, events, id, directory, site, edit };
}

test('rounded elapsed time alone cannot turn a completed queue into a timeout', async t => {
  const { events } = await journal(t);
  const current = events.at(-1).data;
  const limits = validateConfig(config).limits;
  current.elapsed_ms = limits.run_timeout_ms;
  const result = decideRun({ phase: 'before_commit', limits, current, elapsedMs: current.elapsed_ms,
    nextSeq: current.seq, finishedAt: current.finished_at });
  assert.equal(result.summary.status, 'success');
  assert.equal(result.summary.stop_reason, 'queue_exhausted');
});

test('shared deadline survives cancellation during the final pause snapshot', async t => {
  const { data_dir, request, site } = await setup(t);
  const deadline = Date.now() + 60000, cancel = new AbortController();
  const initialize = Admission.prototype.initialize;
  t.mock.method(Admission.prototype, 'initialize', async function (open) {
    await initialize.call(this, open);
    this.limited(config.allowed_hosts, deadline);
  });
  const snapshot = RunStore.prototype.snapshot;
  t.mock.method(RunStore.prototype, 'snapshot', async function (name, state) {
    await snapshot.call(this, name, state);
    if (state.lifecycle_state === 'paused') cancel.abort();
  });
  const batch = await Array.fromAsync(collectMany([{ request, source: config }], {
    data_dir, signal: cancel.signal, pause_signal: AbortSignal.abort()
  }));
  const { data, run_id } = batch.at(-1).event;
  assert.equal(data.status, 'cancelled');
  assert.equal(data.not_before, new Date(deadline).toISOString());
  assert.deepEqual(await readRun(run_id, { data_dir }), data);
  await exportRun(run_id, { data_dir, format: 'json' });
  assert.deepEqual(site.hits, []);
});

for (const sql of ["DELETE FROM meta WHERE key='paused_at'", "UPDATE meta SET value='1' WHERE key='paused_at'"])
  test('resume replays the pause clock before writing or fetching after ' + sql, async t => {
    const { id, data_dir, directory, edit, site } = await journal(t, true);
    const path = join(directory, 'events.jsonl'), before = await readFile(path);
    edit(sql);
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    assert.deepEqual(await readFile(path), before);
    assert.deepEqual(site.hits, []);
  });

test('a second pause cannot erase a rate limit even if both summary copies agree', async t => {
  const { data_dir, id, edit, site } = await journal(t, false, '/status/429');
  const [again] = await Array.fromAsync(resume(id, { data_dir }));
  assert.equal(again.type, 'run_paused');
  edit(`UPDATE meta SET value='0' WHERE key='not_before';
    UPDATE meta SET value=json_set(value,'$.not_before',NULL) WHERE key='lifecycle';
    UPDATE events SET json=json_set(json,'$.data.not_before',NULL) WHERE json_extract(json,'$.type')='run_paused'`);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  assert.equal(site.hits.length, 1);
});

test('recovery must name the actual preceding lifecycle state', async t => {
  const { data_dir, id, edit } = await journal(t, true);
  const tail = await Array.fromAsync(resume(id, { data_dir }));
  assert.equal(tail[0].data.previous_state, 'paused');
  await exportRun(id, { data_dir, format: 'json' });
  edit("UPDATE events SET json=json_set(json,'$.data.previous_state','running') WHERE seq=3");
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
});

for (const [field, value] of [
  ['coverage', "'capped'"], ['status', "'failed'"], ['lifecycle_state', "'cancelled'"],
  ['errors.HTTP_ERROR', 1], ['stop_reason', "'page_failures'"], ['paused_ms', 1000]
]) test('export and cleanup check independently reconstructed ' + field, async t => {
  const { data_dir, id, edit } = await journal(t);
  edit(`UPDATE meta SET value=json_set(value,'$.${field}',${value}) WHERE key='lifecycle';
    UPDATE events SET json=json_set(json,'$.data.${field}',${value}) WHERE seq=(SELECT max(seq) FROM events);
    ${field === 'paused_ms' ? "UPDATE meta SET value='1000' WHERE key='paused_ms'" : ''}`);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  const plan = await planCleanup({ data_dir, run_ids: [id], retain_days: 0 });
  assert.equal(plan.entries.find(row => row.run_id === id).reason, 'invalid_journal');
});

test('a successful page cannot point to a failed attempt in both saved copies', async t => {
  const { data_dir, id, edit } = await journal(t);
  edit(`UPDATE events SET json=json_set(json,'$.data.outcome','failed') WHERE seq=3;
    UPDATE jobs SET last_attempt=(SELECT json FROM events WHERE seq=3)`);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
});

async function client(t) {
  const { data_dir, events } = await journal(t);
  const cli = join(data_dir, 'fake.mjs'), input = join(data_dir, 'source.json');
  await writeFile(input, JSON.stringify(config));
  const invoke = async (rows, args = ['--data-dir', data_dir], env = {}) => {
    rows.forEach((e, i) => { e.seq = i + 1; });
    rows.at(-1).data.seq = rows.length;
    await writeFile(cli, 'for (const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row));');
    const child = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--cli', cli, '--source', input, ...args],
      { encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env } });
    assert.ifError(child.error);
    return child;
  };
  return { events, invoke, data_dir };
}
const faults = {
  'missing page result': rows => rows.splice(rows.findIndex(e => e.type === 'page_result'), 1),
  'missing attempt result': rows => rows.splice(rows.findIndex(e => e.type === 'attempt_result'), 1),
  'contradictory attempt': rows => { rows.find(e => e.type === 'attempt_result').data.outcome = 'failed'; },
  'wrong attempt count': rows => { rows.at(-1).data.counts.attempts++; },
  'negative network count': rows => { rows.at(-1).data.counts.network_requests = -1; },
  'inconsistent pending count': rows => { rows.at(-1).data.counts.pending_pages++; },
  'capped success': rows => { rows.at(-1).data.coverage = 'capped'; },
  'missing completion time': rows => { rows.at(-1).data.finished_at = null; },
  'wrong record version': rows => { rows.find(e => e.type === 'record_committed').data.schema_version = '3'; }
};
for (const [name, change] of Object.entries(faults)) test('Python rejects exit zero with ' + name, async t => {
  const { events, invoke } = await client(t);
  assert.equal((await invoke(events)).status, 0);
  change(events);
  const child = await invoke(events);
  assert.notEqual(child.status, 0);
  if (name === 'wrong record version') assert.equal(child.stdout, '');
});

for (const option of ['--data-dir', '--data-d']) test('Python rejects ambiguous option ' + option, async t => {
  const { invoke, events, data_dir } = await client(t);
  const result = await invoke(events, option === '--data-dir' ? [option, data_dir, option, data_dir] : [option, data_dir]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('Python prints lossless JSON on an ASCII output stream', async t => {
  const { events, invoke } = await client(t);
  const record = events.find(e => e.type === 'record_committed').data;
  const child = await invoke(events, undefined, { PYTHONIOENCODING: 'ascii:strict' });
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(child.stdout), record);
});
