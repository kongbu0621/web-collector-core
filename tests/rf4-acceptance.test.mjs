import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, readRun, exportRun } from '../dist/index.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf4-recovery-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false });
  config.extraction.item_selector = 'article';
  return { site, options: { source: config, data_dir },
    request: { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/items'] } };
}
async function drain(events, seen = []) { for await (const e of events) seen.push(e); return seen; }
async function verifyExport(id, data_dir, state) {
  // Also verifies exclusive writer admission in a separate operation.
  const report = await exportRun(id, { data_dir, format: 'json' });
  const bytes = await readFile(join(data_dir, report.path));
  assert.equal(report.snapshot_seq, state.seq);
  assert.equal(report.records, 2);
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'));
  const records = JSON.parse(bytes);
  assert.deepEqual(records.map(r => r.payload.title), ['First', 'Second']);
  assert.equal(new Set(records.map(r => r.record_key)).size, 2);
}
for (const entry of ['collect', 'resume']) for (const type of ['page_result', 'run_finished']) {
  test('RF4 G01 ' + entry + ' primary storage plus sync and async cleanup at ' + type, async t => {
    const { site, options, request } = await setup(t), { data_dir } = options;
    const pause = new AbortController();
    pause.abort();
    const id = entry === 'resume' ? (await drain(collect(request, { ...options, pause_signal: pause.signal })))[0].run_id : undefined;
    const order = [], seen = [], append = RunStore.prototype.append;
    t.mock.method(RunStore.prototype, 'append', async function (file, data, ...args) {
      if (data.type !== type) return append.call(this, file, data, ...args);
      this.owner.resources.defer('sync', () => { order.push('sync'); throw new Error('fixture sync'); }, 0);
      this.owner.resources.defer('async', async () => { await Promise.resolve(); order.push('async'); throw new Error('fixture async'); }, 1);
      this.owner.resources.defer('after-lock', () => { order.push('last'); }, 40);
      throw new CollectorError('STORAGE_ERROR', 'primary', 'Fixture after commit.');
    });
    await assert.rejects(drain(id ? resume(id, options) : collect(request, options), seen), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      assert.equal(error.stage, 'primary');
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.cause.errors[1].cause.errors.length, 2);
      return true;
    });
    t.mock.restoreAll();
    assert.deepEqual(order, ['sync', 'async', 'last']);
    assert.ok(!seen.some(e => e.type === 'run_finished'));
    const run = seen[0].run_id, state = await readRun(run, { data_dir });
    assert.equal(state.resumable, type !== 'run_finished');
    assert.equal(state.status, state.resumable ? null : 'success');
    assert.equal(state.seq, seen.at(-1).seq + 1);
    await verifyExport(run, data_dir, state);
    if (state.resumable) {
      const rest = await drain(resume(run, options));
      assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'run_finished']);
      assert.equal(rest.at(-1).data.status, 'success');
    }
    assert.equal(site.hits.length, 1);
  });
}

// Only the designated crash cases kill the fixture process. A normal exit,
// a timeout or a signal at the wrong point fails the test.
const crash = `
import { writeFileSync } from 'node:fs';
import { collect } from './dist/index.js';
import { RunStore } from './dist/storage/run-store.js';
import { Channel } from './dist/core/channel.js';
const { request, options, window, marker } = JSON.parse(process.env.RF4_CRASH);
const delivered = [];
const stop = (run_id, point) => {
  if (point !== window) return;
  writeFileSync(marker, JSON.stringify({ run_id, point, delivered }));
  process.kill(process.pid, 'SIGKILL');
};
const append = RunStore.prototype.append;
RunStore.prototype.append = async function (file, value, ...args) {
  if (file === this.records) stop(this.run_id, 'page');
  if (value.type === 'record_committed') stop(this.run_id, 'record');
  if (value.type === 'run_finished') stop(this.run_id, 'ending');
  return append.call(this, file, value, ...args);
};
const put = Channel.prototype.put;
Channel.prototype.put = async function (event, ...args) {
  if (event.type === 'run_finished') stop(event.run_id, 'channel');
  return put.call(this, event, ...args);
};
for await (const e of collect(request, options)) delivered.push(e.type);
`;
for (const window of ['page', 'record', 'ending', 'channel']) test('RF4 G07 subprocess crash before ' + window + ' output', async t => {
  const { site, options, request } = await setup(t), { data_dir } = options;
  const marker = join(data_dir, 'checkpoint');
  const env = { ...process.env, RF4_CRASH: JSON.stringify({ request, options, window, marker }) };
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', crash],
    { cwd, env, timeout: 20000 }).catch(error => error);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.equal(result.killed, false);
  const { run_id, point, delivered } = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(point, window);
  assert.ok(!delivered.includes('run_finished'));
  const state = await readRun(run_id, { data_dir });
  const resumable = ['page', 'record'].includes(window);
  assert.equal(state.resumable, resumable);
  assert.equal(state.status, resumable ? null : 'success');
  assert.equal(state.counts.records, 2);
  assert.equal(state.counts.attempts, 1);
  assert.equal(state.seq, { page: 3, record: 4, ending: 7, channel: 7 }[window]);
  await verifyExport(run_id, data_dir, state);
  if (resumable) {
    const rest = await drain(resume(run_id, options));
    assert.equal(rest[0].seq, state.seq + 1);
    assert.equal(rest.filter(e => e.type === 'record_committed').length, window === 'page' ? 2 : 1);
    assert.equal(rest.at(-1).data.status, 'success');
  } else {
    await assert.rejects(drain(resume(run_id, options)), { code: 'RESUME_INCOMPATIBLE' });
    assert.deepEqual(await readRun(run_id, { data_dir }), state);
  }
  const db = new DatabaseSync(join(data_dir, 'runs', run_id, 'run.sqlite'), { readOnly: true });
  try {
    const events = db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json));
    assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
    assert.equal(events.filter(e => e.type === 'record_committed').length, 2);
    assert.equal(events.filter(e => e.type === 'run_finished').length, 1);
  } finally { db.close(); }
  assert.equal(site.hits.length, 1);
});

// Once finish() has settled the budget, time spent in a final snapshot
// cannot spend more of it. A late explicit stop still competes until E1.
for (const phase of ['backend', 'snapshot']) for (const stop of ['before', 'after']) {
  test('RF4 G02/G08 ' + phase + ' deadline with cancellation ' + stop + ' E1', async t => {
    const { options, request } = await setup(t);
    const { ImpitBackend } = await import('../dist/backends/impit.js');
    const pause = new AbortController(), cancel = new AbortController();
    options.source.limits.run_timeout_ms = 1300;
    let waited = false, injected = false;
    const wait = async () => {
      if (waited) return;
      waited = true;
      if (phase === 'snapshot') pause.abort();
      await new Promise(resolve => setTimeout(resolve, 1450));
      if (stop === 'before') cancel.abort();
    };
    const close = ImpitBackend.prototype.close, p = RunStore.prototype, { snapshot, append } = p;
    t.mock.method(ImpitBackend.prototype, 'close', async function () {
      await close.call(this);
      if (phase === 'backend') await wait();
    });
    t.mock.method(p, 'snapshot', async function (file, data) {
      await snapshot.call(this, file, data);
      if (phase === 'snapshot' && file === 'state.json' && data.finished_at) await wait();
    });
    t.mock.method(p, 'append', async function (file, data, ...args) {
      if (data.type === 'run_finished' || data.type === 'run_paused') {
        injected = true;
        if (stop === 'after') cancel.abort();
      }
      return append.call(this, file, data, ...args);
    });
    const seen = await drain(collect(request, { ...options, pause_signal: pause.signal, signal: cancel.signal }));
    assert.ok(waited && injected && cancel.signal.aborted);
    const last = seen.at(-1), state = last.data;
    assert.equal(state.status, stop === 'before' ? 'cancelled' : phase === 'backend' ? 'partial' : null);
    assert.equal(state.elapsed_ms === 1300, phase === 'backend');
    assert.equal(state.stop_reason, stop === 'before' ? 'caller_cancelled' : phase === 'backend' ? 'run_timeout' : 'caller_paused');
    assert.deepEqual(await readRun(last.run_id, options), state);
    assert.equal(seen.filter(e => e.type === 'run_finished' || e.type === 'run_paused').length, 1);
  });
}
