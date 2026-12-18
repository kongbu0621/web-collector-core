import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, readRun, exportRun } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

// Leave all normal cleanup to the next process. Record what actually reached
// the consumer separately from the SQLite commit and the two derived files.
const child = `
import { writeFileSync } from 'node:fs';
import { collect, resume } from './dist/index.js';
import { Channel } from './dist/core/channel.js';
import { RunStore } from './dist/storage/run-store.js';
const { request, options, id, point, marker } = JSON.parse(process.env.RF4_RECOVERY);
const delivered = [], accepted = [];
const put = Channel.prototype.put;
Channel.prototype.put = async function (event, ...args) {
  await put.call(this, event, ...args);
  accepted.push(event);
};
function stop(store, at) {
  if (at !== point) return;
  writeFileSync(marker, JSON.stringify({ at, run: store.run_id, accepted, delivered }));
  process.exit(86);
}
const { commitPage, append } = RunStore.prototype;
RunStore.prototype.commitPage = function (...args) {
  stop(this, 'before-page');
  return commitPage.apply(this, args);
};
let acknowledgements = 0;
RunStore.prototype.append = function (file, value, ...args) {
  if (file === this.records) stop(this, 'records');
  if (value.type === 'record_committed' && ++acknowledgements === 2) stop(this, 'second-ack');
  if (value.type === 'page_result') stop(this, 'page-result');
  return append.call(this, file, value, ...args);
};
for await (const event of id ? resume(id, options) : collect(request, options)) delivered.push(event);
`;

function journal(dir) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try {
    const events = db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json));
    const rows = db.prepare('SELECT json,acknowledged FROM records ORDER BY id').all();
    const job = db.prepare('SELECT reported,attempts,status FROM jobs').get();
    assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
    return { events, records: rows.map(r => JSON.parse(r.json)), flags: rows.map(r => r.acknowledged), job };
  } finally { db.close(); }
}

async function lines(dir, file) {
  const text = await readFile(join(dir, file), 'utf8');
  if (!text) return [];
  assert.ok(text.endsWith('\n'));
  return text.slice(0, -1).split('\n').map(line => JSON.parse(line));
}

for (const entry of ['collect', 'resume']) for (const [point, cap, flags] of [
  ['before-page', 1, []], ['before-page', 2, []], ['records', 2, [0, 0]],
  ['second-ack', 2, [1, 1]], ['page-result', 2, [1, 1]],
]) {
  test(`RF4 G03/G07 ${entry} exits at ${point}, attempt limit ${cap}`, async t => {
    const site = await fixture();
    t.after(() => site.close());
    const data_dir = await mkdtemp(join(tmpdir(), 'rf4-restart-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 30000,
      max_attempts_per_request: cap, max_total_attempts: cap } });
    config.extraction.item_selector = 'article';
    const options = { source: config, data_dir };
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/items'] };
    const prior = entry === 'resume' ?
      await Array.fromAsync(collect(request, { ...options, pause_signal: AbortSignal.abort() })) : [];
    const id = prior[0]?.run_id, marker = join(data_dir, 'checkpoint');
    if (entry === 'resume') assert.equal(prior.at(-1).type, 'run_paused');
    const env = { ...process.env, RF4_RECOVERY: JSON.stringify({ request, options, id, point, marker }) };
    const exit = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', child],
      { cwd: new URL('..', import.meta.url), env, timeout: 30000 }).catch(error => error);
    assert.equal(exit.code, 86, exit.stderr);
    const { run, at, delivered, accepted } = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(at, point);
    if (id) assert.equal(run, id);
    const dir = join(data_dir, 'runs', run);
    const before = journal(dir), state = await readRun(run, { data_dir });
    assert.equal(state.resumable, true);
    assert.equal(state.seq, before.events.length);
    assert.equal(before.job.attempts, 1);
    assert.equal(before.job.status === 'pending', point === 'before-page');
    assert.equal(before.job.reported, Number(point === 'page-result'));
    assert.deepEqual(before.flags, flags);
    assert.equal(site.hits.length, 1);
    const pending = Number(point === 'second-ack' || point === 'page-result');
    assert.deepEqual([...prior, ...accepted], before.events.slice(0, state.seq - pending));
    // The outer async iterator can still be yielding the last accepted event.
    assert.ok(accepted.length - delivered.length <= 1);
    assert.deepEqual(delivered, accepted.slice(0, delivered.length));
    assert.deepEqual(await lines(dir, 'events.jsonl'), [...prior, ...accepted]);
    assert.deepEqual(await lines(dir, 'records.jsonl'), point === 'records' ? [] : before.records);

    const rest = await Array.fromAsync(resume(run, options));
    const final = await readRun(run, { data_dir }), after = journal(dir);
    const attempts = point === 'before-page' ? cap : 1;
    const titles = cap === 1 ? [] : ['First', 'Second'];
    assert.equal(rest[0].seq, state.seq + 1);
    assert.equal(rest[0].type, 'run_resumed');
    assert.equal(final.status, cap === 1 ? 'failed' : 'success');
    assert.equal(final.resumable, false);
    assert.equal(final.seq, after.events.length);
    assert.equal(final.counts.attempts, attempts);
    assert.equal(site.hits.length, attempts);
    assert.deepEqual(after.events, [...before.events, ...rest]);
    assert.deepEqual(after.flags, titles.map(() => 1));
    assert.equal(after.job.reported, 1);
    for (const type of ['page_result', 'run_finished']) assert.equal(after.events.filter(e => e.type === type).length, 1);
    assert.deepEqual(after.events.filter(e => e.type === 'record_committed').map(e => e.data.record_key),
      after.records.map(r => r.record_key));
    assert.deepEqual(await lines(dir, 'events.jsonl'), after.events);
    assert.deepEqual(await lines(dir, 'records.jsonl'), after.records);
    const report = await exportRun(run, { data_dir, format: 'json' });
    assert.equal(report.snapshot_seq, final.seq);
    const records = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
    assert.deepEqual(records, after.records);
    assert.deepEqual(records.map(r => r.payload.title), titles);
  });
}
