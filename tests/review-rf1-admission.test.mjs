import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectMany, exportRun, readRun, resume } from '../dist/index.js';
import { Admission } from '../dist/core/admission.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const limit = 90000;
const limits = { concurrency: 2, per_origin_concurrency: 2, max_total_attempts: 1 };
async function setup(t) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf1-admission-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  function job(source_id) {
    const config = source({ source_id, respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: limit } });
    const request = { schema_version: '4', source_id, seed_urls: [site.base + '/query?id=' + source_id] };
    return { source: config, request };
  }
  return { site, data_dir, job };
}

for (const concurrency of [1, 2]) for (const cut of ['grant', 'reservation', 'writer', 'committed']) {
  test('RF1 last batch attempt at ' + cut + ' with concurrency ' + concurrency, { timeout: 20000 }, async t => {
    const { site, data_dir, job } = await setup(t);
    // check() immediately precedes acquire(). Hold the first grant until the
    // peer is in the real queue, regardless of which crawler started first.
    const queued = Promise.withResolvers();
    const { acquire } = Admission.prototype, { check, elapsed } = TimeBudget.prototype;
    let calls = 0, latest, first, reads = 0;
    t.mock.method(TimeBudget.prototype, 'check', function () {
      latest = this;
      return check.call(this);
    });
    t.mock.method(Admission.prototype, 'acquire', async function (hosts, signal) {
      const n = ++calls, pending = acquire.call(this, hosts, signal);
      if (n === 2) queued.resolve();
      if (n !== 1) return pending;
      first = latest;
      const permit = await pending;
      await queued.promise;
      if (cut === 'grant') first.expire();
      return permit;
    });
    // Simulate the synchronous time reservation crossing the deadline.
    const { appendEvent } = RunStore.prototype;
    t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      if (event.type !== 'attempt_started' || event.run_id !== first.store.run_id)
        return appendEvent.call(this, event, ...args);
      if (cut === 'writer') first.expire();
      if (cut === 'reservation') t.mock.method(TimeBudget.prototype, 'elapsed', function () {
        if (this !== first) return elapsed.call(this);
        return ++reads === 1 ? limit - 1 : limit;
      });
      const result = await appendEvent.call(this, event, ...args);
      if (cut === 'committed') first.expire();
      return result;
    });

    const rows = await Array.fromAsync(collectMany([job('one'), job('two')],
      { data_dir, limits: { ...limits, concurrency }, signal: t.signal }));
    const started = cut === 'committed';
    assert.equal(calls, 2);
    const ends = rows.filter(row => row.event.type === 'run_finished');
    assert.equal(ends.length, 2);
    assert.equal(rows.filter(row => row.event.type === 'attempt_started').length, 1);
    for (const { source_id, event: { run_id, data } } of ends) {
      const holder = run_id === first.store.run_id, success = !holder && !started;
      const attempts = holder ? Number(started) : Number(success);
      assert.equal(data.stop_reason, holder ? 'run_timeout' : success ? 'queue_exhausted' : 'max_total_attempts');
      assert.equal(data.status, success ? 'success' : 'failed');
      assert.equal(data.counts.attempts, attempts);
      assert.equal(data.counts.network_requests, Number(success));
      assert.equal(data.counts.pending_pages, 1 - attempts);
      const types = rows.filter(row => row.source_id === source_id).map(row => row.event.type);
      for (const type of ['attempt_started', 'attempt_result', 'page_result'])
        assert.equal(types.filter(name => name === type).length, attempts, type);
      assert.deepEqual(await readRun(run_id, { data_dir }), data);
      assert.equal((await exportRun(run_id, { data_dir, format: 'json' })).records, Number(success));
      if (success) assert.deepEqual(site.hits.map(h => h.url), ['/query?id=' + source_id]);
    }
    if (cut === 'reservation') assert.ok(reads >= 2);
    if (started) assert.equal(site.hits.length, 0);
  });
}

for (const action of ['pause', 'cancel']) test('RF1 ' + action + ' at the start writer', async t => {
  const { site, data_dir, job } = await setup(t);
  const control = new AbortController(), { appendEvent } = RunStore.prototype;
  t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
    if (event.type === 'attempt_started') control.abort();
    return appendEvent.call(this, event, ...args);
  });
  const rows = await Array.fromAsync(collectMany([job('single')], {
    data_dir, limits, [action === 'pause' ? 'pause_signal' : 'signal']: control.signal,
  }));
  const { run_id, data } = rows.at(-1).event;
  assert.equal(data.stop_reason, action === 'pause' ? 'caller_paused' : 'caller_cancelled');
  assert.equal(data.counts.attempts, 0);
  assert.equal(data.counts.pending_pages, 1);
  assert.equal(site.hits.length, 0);
  assert.deepEqual(await readRun(run_id, { data_dir }), data);
  if (action === 'pause') {
    const events = await Array.fromAsync(resume(run_id, { data_dir }));
    assert.equal(events.at(-1).data.status, 'success');
    assert.equal(events.at(-1).data.counts.attempts, 1);
    assert.equal(site.hits.length, 1);
  }
});

for (const cut of ['rollback', 'derived']) test('RF1 batch charge on start ' + cut, async t => {
  const { site, data_dir, job } = await setup(t);
  const { appendEvent, append } = RunStore.prototype, { exec } = DatabaseSync.prototype;
  const { acquire } = Admission.prototype;
  let pool, db, id, charged;
  t.mock.method(Admission.prototype, 'acquire', function (...args) {
    pool = this;
    return acquire.apply(this, args);
  });
  t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    if (event.type !== 'attempt_started') return appendEvent.call(this, event, ...args);
    db = this.db; id = event.run_id;
    try { return await appendEvent.call(this, event, ...args); }
    finally { db = undefined; }
  });
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    // The deadline check can commit elapsed_ms on this same connection first.
    if (this === db && sql === 'COMMIT' && cut === 'rollback' && charged === undefined &&
        JSON.parse(db.prepare('SELECT json FROM events ORDER BY seq DESC LIMIT 1').get().json).type === 'attempt_started') {
      charged = pool.attempts;
      throw new Error('rollback');
    }
    return exec.call(this, sql);
  });
  t.mock.method(RunStore.prototype, 'append', function (file, value, ...args) {
    if (value.type === 'attempt_started' && cut === 'derived') {
      charged = pool.attempts;
      throw new Error('derived log');
    }
    return append.call(this, file, value, ...args);
  });
  await assert.rejects(Array.fromAsync(collectMany([job('single')], { data_dir, limits })), { code: 'STORAGE_ERROR' });
  const expected = Number(cut === 'derived');
  assert.equal(charged, expected);
  assert.equal(pool.attempts, expected);
  assert.equal((await readRun(id, { data_dir })).counts.attempts, expected);
  assert.equal(site.hits.length, 0);
});

test('RF1 pending reservation preserves queue order, abort and cooldown', async t => {
  const pool = new Admission(limits, []), cancel = new AbortController();
  const first = await pool.acquire(['one'], t.signal);
  const pending = (host, signal = t.signal) => pool.acquire([host], signal).catch(error => error.code);
  const stopped = pending('stop', cancel.signal), cooled = pending('busy');
  const second = pending('two'), third = pending('three');
  cancel.abort();
  pool.limited(['busy'], Date.now() + 60000);
  first(); first();
  assert.equal(await stopped, 'CANCELLED');
  assert.equal(await cooled, 'RATE_LIMITED');
  const permit = await second;
  assert.equal(typeof permit, 'function');
  first.commit();
  permit.commit(); permit.commit();
  assert.equal(await third, 'BUDGET_EXCEEDED');
  permit(); permit();
  assert.equal(pool.attempts, 1);
  assert.equal(pool.running, 0);
  assert.equal(pool.reserved, 0);
});

test('RF1 a returned reservation funds a retry while another source holds its slot', { timeout: 20000 }, async t => {
  const { site, data_dir, job } = await setup(t);
  const jobs = [job('one'), job('two')];
  for (const item of jobs) {
    Object.assign(item.source.limits, { retry_transient_errors: true, retry_base_ms: 1 });
    item.request.seed_urls = [site.base + '/retry-once?id=' + item.source.source_id];
  }
  const { acquire } = Admission.prototype, { check } = TimeBudget.prototype;
  const retry = Promise.withResolvers();
  let calls = 0, latest;
  t.mock.method(TimeBudget.prototype, 'check', function () {
    latest = this;
    return check.call(this);
  });
  t.mock.method(Admission.prototype, 'acquire', async function (hosts, signal) {
    const n = ++calls, timer = latest, pending = acquire.call(this, hosts, signal);
    if (n === 3) retry.resolve();
    if (n !== 1) return pending;
    const permit = await pending;
    await retry.promise;
    timer.expire();
    return permit;
  });
  const rows = await Array.fromAsync(collectMany(jobs, { data_dir, signal: t.signal,
    limits: { ...limits, max_total_attempts: 2 } }));
  assert.equal(calls, 3);
  assert.deepEqual(rows.filter(r => r.event.type === 'attempt_started').map(r => r.event.data.attempt_count), [1, 2]);
  const ends = rows.filter(r => r.event.type === 'run_finished').map(r => r.event.data);
  assert.deepEqual(ends.map(s => s.stop_reason).sort(), ['queue_exhausted', 'run_timeout']);
  assert.equal(site.hits.length, 2);
  assert.equal(site.hits[0].url, site.hits[1].url);
  for (const end of ends) assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
});

for (const mode of ['late peer', 'unused', 'zero starts', 'over limit', 'source cap']) {
  test('RF1 Python checks shared attempts with ' + mode, async t => {
    const { data_dir, job, site } = await setup(t);
    let jobs = [job('one'), job('two')];
    if (mode === 'source cap') {
      jobs = [job('one')];
      jobs[0].source.limits.max_total_attempts = 1;
      jobs[0].request.seed_urls.push(site.base + '/ok');
    }
    const cap = mode === 'over limit' || mode === 'source cap' ? 2 : 1;
    let rows = await Array.fromAsync(collectMany(jobs, { data_dir, limits: { ...limits, max_total_attempts: cap } }));
    const code = { 'source cap': 3, 'over limit': 0 }[mode] ?? 4;
    if (cap === 1) {
      const blocked = rows.find(r => r.event.type === 'warning').source_id;
      // Keep each run's order but deliver the budget warning before its peer's start.
      const early = rows.filter(r => r.source_id === blocked);
      rows = early.concat(rows.filter(r => r.source_id !== blocked));
      if (mode === 'zero starts') {
        rows = early;
        jobs = jobs.filter(j => j.source.source_id === blocked);
      }
    }
    const cli = join(data_dir, 'replay.mjs'), file = join(data_dir, 'jobs.json');
    const declared = mode === 'unused' ? 2 : mode === 'over limit' ? 1 : cap;
    await writeFile(file, JSON.stringify({ jobs, limits: mode === 'zero starts' ? undefined : { max_total_attempts: declared } }));
    await writeFile(cli, 'for (const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row)); process.exitCode=' + code);
    const result = spawnSync('python3', ['examples/python-consumer.py', '--cli', cli, '--jobs', file, '--data-dir', data_dir],
      { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    if (mode === 'late peer' || mode === 'source cap') {
      assert.equal(result.status, code, result.stderr);
      assert.equal(Object.keys(JSON.parse(result.stderr)).length, jobs.length);
    } else {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, mode === 'over limit' ? /Batch attempt limit exceeded/ : /Batch attempt limit not reached/);
    }
  });
}
