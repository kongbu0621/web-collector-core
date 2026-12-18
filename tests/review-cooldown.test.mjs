import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, collectMany, readRun, resume } from '../dist/index.js';
import { ImpitBackend, retryAfter } from '../dist/backends/impit.js';
import { Admission } from '../dist/core/admission.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

test('Retry-After interprets all HTTP dates in UTC in non-UTC time zones', t => {
  const old = process.env.TZ;
  t.after(() => { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; });
  t.mock.method(Date, 'now', () => Date.UTC(2026, 11, 12, 0, 0, 0));
  for (const zone of ['Asia/Shanghai', 'America/New_York', 'UTC']) {
    process.env.TZ = zone;
    for (const text of ['Sat, 12 Dec 2026 00:03:00 GMT', 'Saturday, 12-Dec-26 00:03:00 GMT', 'Sat Dec 12 00:03:00 2026'])
      assert.equal(retryAfter(text), 180000, zone + ' ' + text);
    assert.equal(retryAfter('Sun Nov  6 08:49:37 1994'), 0);
  }
});

test('Retry-After uses a moving fifty year cutoff for two-digit years', t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1));
  assert.equal(retryAfter('Saturday, 01-Jan-50 00:00:00 GMT'), Date.UTC(2050,0,1) - Date.now());
  assert.equal(retryAfter('Wednesday, 01-Jan-76 00:00:00 GMT'), Date.UTC(2076,0,1) - Date.now());
  assert.equal(retryAfter('Thursday, 01-Jan-76 00:00:01 GMT'), 0);
});

test('invalid calendar dates and malformed HTTP days retain the default cooldown', () => {
  for (const text of ['Mon, 31 Feb 2020 00:00:00 GMT', 'Xxx, 01 Jan 2020 00:00:00 GMT',
    'Wed, 01 Jan 2020 24:00:00 GMT', 'Sat Feb 29 00:00:00 2023', 'Monday, 30-Feb-12 00:00:00 GMT'])
    assert.equal(retryAfter(text), null, text);
});

const limits = { concurrency: 1, per_origin_concurrency: 1, max_total_attempts: 2, max_browsers: 0 };
test('queued same-host attempts learn of a cooldown before the busy permit is released', async t => {
  const pool = new Admission(limits, []);
  const release = await pool.acquire(['first'], t.signal);
  t.after(release);
  const pending = pool.acquire(['first'], t.signal).then(() => 'admitted', error => error.code);
  const other = pool.acquire(['other'], t.signal);
  pool.limited(['first'], Date.now() + 60000);
  assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(resolve, 'waiting'))]), 'RATE_LIMITED');
  release();
  (await other)();
});

async function local(t, header = '120') {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-cooldown-'));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(429, { 'retry-after': header }).end();
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(data_dir, { recursive: true, force: true });
  });
  const job = (source_id, extra = {}) => ({
    source: source({ source_id, respect_robots_txt: false, ...extra }),
    request: { schema_version: '4', source_id, seed_urls: ['http://127.0.0.1:' + server.address().port + '/' + source_id] }
  });
  return { data_dir, hits, job };
}

test('an invalid past date from a real HTTP response does not allow an immediate retry', async t => {
  const { data_dir, hits, job } = await local(t, 'Mon, 31 Feb 2020 00:00:00 GMT');
  const { request, source } = job('bad-date');
  const start = Date.now();
  const end = (await Array.fromAsync(collect(request, { source, data_dir }))).at(-1);
  assert.ok(Date.parse(end.data.not_before) >= start + 60000);
  await Array.fromAsync(resume(end.run_id, { data_dir }));
  assert.equal(hits.length, 1);
});

for (const stage of ['session save', 'result commit']) {
  test('cooldown survives a storage failure during ' + stage, async t => {
    const { data_dir, hits, job } = await local(t);
    const { request, source } = job('durable', { session_ref: 'foo' });
    const fail = () => { throw new CollectorError('STORAGE_ERROR', 'storage', 'fixture'); };
    const append = RunStore.prototype.appendEvent;
    if (stage === 'session save') t.mock.method(SessionStore.prototype, 'save', fail);
    else t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...rest) {
      if (event.type === 'attempt_result') fail();
      return append.call(this, event, ...rest);
    });
    let id;
    await assert.rejects(async () => {
      for await (const event of collect(request, { source, data_dir })) id = event.run_id;
    }, { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    const interrupted = await readRun(id, { data_dir });
    assert.equal(interrupted.lifecycle_state, 'running');
    const again = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(hits, ['/durable']);
    assert.equal(again.at(-1).type, 'run_paused');
    assert.equal(again.at(-1).data.not_before, interrupted.not_before);
    assert.ok(Date.parse(interrupted.not_before) > Date.now());
  });
}

for (const entry of ['collect', 'resume', 'batch']) for (const robots of [false, true]) {
  test('RF2a ' + entry + ' retains a rolled-back 429 deadline from ' + (robots ? 'robots' : 'target'), async t => {
    const { data_dir, hits, job } = await local(t);
    const item = job('limited', { respect_robots_txt: robots });
    let id;
    if (entry === 'resume') {
      const rows = await Array.fromAsync(collect(item.request, { data_dir, source: item.source, pause_signal: AbortSignal.abort() }));
      id = rows.at(-1).run_id;
    }
    // Fail after the write but before SQLite COMMIT. The next transaction
    // must use the original deadline, even if cleanup takes time.
    const deadlines = [], put = RunStore.prototype.put;
    t.mock.method(RunStore.prototype, 'put', function (key, value) {
      put.call(this, key, value);
      if (key !== 'not_before' || !value) return;
      deadlines.push(value);
      if (deadlines.length === 1) throw new Error('rollback');
    });
    const reader = entry === 'batch' ? collectMany([item], { data_dir }) : entry === 'resume'
      ? resume(id, { data_dir }) : collect(item.request, { data_dir, source: item.source });
    const events = [];
    await assert.rejects(async () => {
      for await (const row of reader) events.push(row.event ?? row);
    }, { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    assert.equal(events.at(-1).type, 'attempt_started');
    const state = await readRun(events[0].run_id, { data_dir });
    assert.equal(state.lifecycle_state, 'running');
    assert.equal(state.counts.attempts, 1);
    assert.equal(state.resumable, true);
    const end = (await Array.fromAsync(resume(state.run_id, { data_dir }))).at(-1).data;
    assert.deepEqual(hits, [robots ? '/robots.txt' : '/limited']);
    assert.deepEqual(deadlines, [deadlines[0], deadlines[0]]);
    assert.equal(Date.parse(state.not_before), deadlines[0]);
    assert.equal(end.not_before, state.not_before);
    assert.equal(end.stop_reason, 'rate_limited');
  });
}

for (const committed of [false, true]) {
  test('RF2a 429 write fails ' + (committed ? 'after commit' : 'persistently') + ' during pause', async t => {
    const { data_dir, hits, job } = await local(t);
    const { request, source } = job('limited');
    const pause = new AbortController(), defer = RunStore.prototype.deferUntil;
    const deadlines = [];
    t.mock.method(RunStore.prototype, 'deferUntil', function (until) {
      deadlines.push(until);
      if (committed) defer.call(this, until);
      pause.abort();
      throw new CollectorError('STORAGE_ERROR', deadlines.length === 1 ? 'first' : 'second', 'Write failed.');
    });
    let id;
    await assert.rejects(async () => {
      for await (const event of collect(request, { source, data_dir, pause_signal: pause.signal })) id = event.run_id;
    }, { code: 'STORAGE_ERROR', stage: 'first' });
    assert.equal(deadlines.length, committed ? 1 : 2);
    assert.equal(new Set(deadlines).size, 1);
    const state = await readRun(id, { data_dir });
    assert.equal(state.lifecycle_state, 'running');
    assert.equal(state.not_before, committed ? new Date(deadlines[0]).toISOString() : null);
    assert.deepEqual(hits, ['/limited']);
  });
}

test('shared cooldown interrupts a pacing wait longer than the HTTP timeout', { timeout: 15000 }, async t => {
  const { data_dir, hits, job } = await local(t);
  const pace = ImpitBackend.prototype.pace;
  const ready = Promise.withResolvers(), waiting = Promise.withResolvers();
  t.mock.method(ImpitBackend.prototype, 'pace', async function (url, ...rest) {
    if (url.pathname === '/peer') {
      await ready.promise;
      const paused = pace.call(this, url, ...rest);
      waiting.resolve();
      return paused;
    }
    await pace.call(this, url, ...rest);
    ready.resolve();
    await waiting.promise;
  });
  const settings = { limits: { min_interval_ms: 10000, http_timeout_ms: 1800, run_timeout_ms: 12000 } };
  const events = await Array.fromAsync(collectMany([job('first', settings), job('peer', settings)], {
    data_dir, signal: t.signal, limits: { ...limits, concurrency: 2, per_origin_concurrency: 2 }
  }));
  assert.deepEqual(hits, ['/first']);
  const paused = events.filter(x => x.event.type === 'run_paused');
  assert.equal(paused.length, 2);
  assert.equal(paused[0].event.data.not_before, paused[1].event.data.not_before);
  assert.equal(paused.find(x => x.source_id === 'peer').event.data.counts.network_requests, 0);
});
