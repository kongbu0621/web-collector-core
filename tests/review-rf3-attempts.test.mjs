import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { ResultCommit } from '../dist/core/result-commit.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, failed, extra = {}) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-attempt-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, run_timeout_ms: 30000, retry_transient_errors: true, retry_base_ms: 1,
  } });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + (failed ? '/status/404' : '/ok')] };
  const seen = [];
  async function drain() {
    for await (const event of collect(request, { source: config, data_dir, ...extra })) seen.push(event);
  }
  return { site, data_dir, seen, drain };
}

function journal(dir) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json)); }
  finally { db.close(); }
}

const lines = async dir => (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);

async function recover({ site, data_dir, seen }, receipt, failed) {
  const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
  const start = receipt.type === 'attempt_started';
  const log = journal(dir);
  assert.equal(site.hits.length, Number(!start));
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.seq, seen.length + 1);
  assert.equal(log.length, seen.length + Number(receipt.committed));
  assert.deepEqual(log.slice(0, seen.length), seen);
  if (receipt.committed) assert.equal(log.at(-1).type, receipt.type);
  assert.deepEqual(await lines(dir), log.slice(0, seen.length + receipt.derived));
  const state = await readRun(id, { data_dir });
  assert.equal(state.lifecycle_state, 'running');
  assert.equal(state.counts.attempts, Number(!start || receipt.committed));
  assert.equal(state.counts.pending_pages, 1);
  assert.equal(state.seq, log.length);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);

  const rest = await Array.fromAsync(resume(id, { data_dir }));
  const all = [...log, ...rest], summary = rest.at(-1).data;
  const reuse = !start && failed && receipt.committed;
  assert.equal(rest[0].type, 'run_resumed');
  assert.equal(site.hits.length, start || reuse ? 1 : 2);
  assert.equal(summary.counts.attempts, state.counts.attempts + Number(!reuse));
  assert.equal(summary.status, failed ? 'failed' : 'success');
  assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i + 1));
  assert.equal(all.filter(e => e.type === 'page_result').length, 1);
  const results = all.filter(e => e.type === 'attempt_result');
  assert.equal(results.length, 1 + Number(!start && receipt.committed && !reuse));
  for (const event of results) {
    const previous = all[event.seq - 2];
    assert.equal(previous.type, 'attempt_started');
    for (const key of ['request_id', 'backend', 'attempt_count']) assert.equal(event.data[key], previous.data[key]);
    assert.equal(event.data.outcome, failed ? 'failed' : 'valid');
  }
  assert.deepEqual(await lines(dir), all);
  assert.deepEqual(journal(dir), all);
  assert.deepEqual(await readRun(id, { data_dir }), summary);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, Number(!failed));
}

// The same exception from a backend is retryable. From a writer it must
// leave the current request pending, including when a stop is racing it.
for (const kind of ['start', 'valid', 'failed']) for (const cut of ['before', 'committed', 'synced'])
for (const stop of ['none', 'pause_signal', 'signal']) {
  test(`RF3 attempt persistence ${kind} ${cut} ${stop}`, async t => {
    const control = new AbortController(), failed = kind === 'failed';
    const ctx = await setup(t, failed, stop === 'none' ? {} : { [stop]: control.signal });
    const target = kind === 'start' ? 'attempt_started' : 'attempt_result';
    const method = cut === 'committed' ? 'append' : 'appendEvent';
    const original = RunStore.prototype[method];
    let receipt;
    const mock = t.mock.method(RunStore.prototype, method, async function (...args) {
      const [event, progress] = cut === 'committed' ? args.slice(1) : args;
      if (event.type !== target || receipt) return original.apply(this, args);
      receipt = progress;
      if (cut === 'synced') await original.apply(this, args);
      control.abort();
      throw new CollectorError('HTTP_ERROR', 'output', 'Typed writer failure.', true);
    });
    await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR', stage: 'storage', retryable: false });
    mock.mock.restore();
    assert.equal(receipt.committed, cut !== 'before');
    assert.equal(receipt.derived, Number(cut === 'synced'));
    await recover(ctx, receipt, failed);
  });
}

const mutations = [
  ['request', d => { d.request_id += '-other'; }],
  ['backend', d => { d.backend = 'chromium'; }],
  ['ordinal', d => { d.attempt_count++; }],
  ['missing error', d => { d.outcome = 'failed'; }],
  ['unexpected deadline', d => { d.not_before = new Date().toISOString(); }],
  ['failed with valid outcome', d => { d.outcome = 'valid'; }],
  ['failed error backend', d => { d.error.backend = 'camoufox'; }],
  ['failed error ordinal', d => { d.error.attempt_count++; }],
  ['failed rate limit without deadline', d => { d.error.code = 'RATE_LIMITED'; d.not_before = null; }],
];

for (const [name, change] of mutations) {
  test('RF3 rolls back attempt result with ' + name, async t => {
    const failed = name.startsWith('failed'), ctx = await setup(t, failed);
    const { appendEvent } = RunStore.prototype;
    let receipt;
    const mock = t.mock.method(RunStore.prototype, 'appendEvent', function (event, progress, ...rest) {
      if (!receipt && event.type === 'attempt_result') {
        receipt = progress;
        change(event.data);
      }
      return appendEvent.call(this, event, progress, ...rest);
    });
    await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR' });
    mock.mock.restore();
    assert.equal(receipt.committed, false);
    assert.equal(receipt.derived, 0);
    await recover(ctx, receipt, failed);
  });
}

for (const cut of ['second start', 'second result', 'retry after success', 'stale result']) {
  test('RF3 rejects ' + cut + ' before writing a second event', async t => {
    const ctx = await setup(t, false), { appendEvent } = RunStore.prototype;
    let start, rejected;
    t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      if (event.type === 'attempt_result' && cut === 'stale result' && !start) {
        start = event;
        throw new Error('interrupt before the result');
      }
      const value = await appendEvent.call(this, event, ...args);
      if (event.type === 'attempt_started' && cut !== 'stale result' && !start) start = event;
      const target = cut === 'stale result' ? 'run_resumed' : cut === 'second start' ? 'attempt_started' : 'attempt_result';
      if (event.type === target && !rejected) {
        const extra = structuredClone(cut === 'second result' ? event : start);
        extra.seq = event.seq + 1;
        if (extra.type === 'attempt_started') extra.data.attempt_count++;
        try { await appendEvent.call(this, extra); }
        catch (error) { rejected = error.code; }
      }
      return value;
    });
    if (cut === 'stale result') {
      await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR' });
      ctx.seen.push(...await Array.fromAsync(resume(ctx.seen[0].run_id, { data_dir: ctx.data_dir })));
    } else await ctx.drain();
    assert.equal(rejected, 'STORAGE_ERROR');
    assert.equal(ctx.seen.at(-1).data.status, 'success');
    assert.equal(ctx.site.hits.length, cut === 'stale result' ? 2 : 1);
    assert.deepEqual(ctx.seen.map(e => e.seq), ctx.seen.map((_, i) => i + 1));
    assert.deepEqual(journal(join(ctx.data_dir, 'runs', ctx.seen[0].run_id)), ctx.seen);
  });
}

// Identical codes have different meanings depending on the failing operation.
for (const code of ['PAUSED', 'CANCELLED', 'BUDGET_EXCEEDED', 'STORAGE_ERROR']) {
  test('RF3 preserves admission decisions separately from writer errors ' + code, async () => {
    const failure = new CollectorError(code, 'runtime', 'Decision.');
    const store = {
      run_id: 'fc218221-efb2-48b3-a244-e32aa7ff8eb0', seq: 1,
      appendEvent(event, progress, check) {
        if (check && !check()) return false;
        throw failure;
      },
    };
    const writer = new ResultCommit(store, async () => assert.fail('unexpected delivery'));
    const data = { request_id: 'request', attempt_count: 1, backend: 'impit' };
    await assert.rejects(writer.emit('attempt_started', data, () => { throw failure; }), error => error === failure);
    assert.equal(await writer.emit('attempt_started', data, () => false), false);
    await assert.rejects(writer.emit('attempt_started', data, () => true),
      error => code === 'STORAGE_ERROR' ? error === failure : error.code === 'STORAGE_ERROR' && error !== failure);
  });
}
