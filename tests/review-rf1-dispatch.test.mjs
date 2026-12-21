import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { RunStore } from '../dist/storage/run-store.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, path = '/ok', robots = false, limits = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-dispatch-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  // An already-aborted fetch can reject without reaching the server. Check
  // the client boundary too, including every redirect and retry.
  const calls = [];
  const open = ImpitBackend.prototype.start;
  t.mock.method(ImpitBackend.prototype, 'start', async function () {
    await open.call(this);
    const send = this.client.fetch.bind(this.client);
    this.client.fetch = (url, options) => {
      calls.push(new URL(url).pathname);
      return send(url, options);
    };
  });
  t.after(() => assert.deepEqual(calls, site.hits.map(hit => hit.url)));
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
  const config = source({ respect_robots_txt: robots, limits: {
    min_interval_ms: 0, http_timeout_ms: 30000, run_timeout_ms: 120000, ...limits,
  } });
  const start = options => collect(request, { data_dir, source: config, ...options });
  return { data_dir, site, start };
}

// Move only the monotonic clock while SQLite is blocking the timer queue.
// The real server and the persisted counter independently observe dispatch.
function duringCommit(t, index, advance, action) {
  const now = performance.now.bind(performance);
  let offset = 0, writes = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  const { networkRequest } = RunStore.prototype;
  return t.mock.method(RunStore.prototype, 'networkRequest', function () {
    networkRequest.call(this);
    if (++writes === index) {
      offset += advance;
      action?.();
    }
  });
}

for (const budget of ['run', 'http']) {
  for (const [name, path, robots, prior] of [
    ['direct', '/ok', false, []], ['robots', '/ok', true, []],
    ['after robots', '/ok', true, ['/robots.txt']], ['redirect', '/redirect', false, ['/redirect']],
  ]) {
    test(`RF1 ${budget} deadline during ${name} counter commit prevents dispatch`, async t => {
      const { data_dir, site, start } = await setup(t, path, robots, budget === 'run' ? { run_timeout_ms: 15000 } : {});
      const id = prior.length ? (await Array.fromAsync(start({ pause_signal: AbortSignal.abort() })))[0].run_id : null;
      const write = duringCommit(t, prior.length + 1, budget === 'run' ? 15000 : 30000);
      const events = await Array.fromAsync(id ? resume(id, { data_dir }) : start());
      const end = events.at(-1).data;
      assert.equal(write.mock.callCount(), prior.length + 1);
      assert.deepEqual(site.hits.map(h => h.url), prior);
      assert.equal(end.counts.network_requests, prior.length);
      assert.equal(end.counts.attempts, 1);
      assert.equal(end.stop_reason, budget === 'run' ? 'run_timeout' : 'page_failures');
      assert.deepEqual(end.errors, budget === 'run' ? { BUDGET_EXCEEDED: 1 } : { TIMEOUT: 1 });
      assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
      assert.equal((await exportRun(end.run_id, { data_dir, format: 'json' })).records, 0);
    });
  }
}

for (const stop of ['pause', 'cancel']) {
  test('RF1 ' + stop + ' at counter commit keeps the attempt without a request', async t => {
    const { data_dir, site, start } = await setup(t);
    const controller = new AbortController();
    duringCommit(t, 1, 0, () => controller.abort());
    const events = await Array.fromAsync(start({ [stop === 'pause' ? 'pause_signal' : 'signal']: controller.signal }));
    const end = events.at(-1).data;
    assert.equal(end.stop_reason, stop === 'pause' ? 'caller_paused' : 'caller_cancelled');
    assert.equal(end.counts.attempts, 1);
    assert.equal(end.counts.network_requests, 0);
    assert.equal(site.hits.length, 0);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    assert.equal((await exportRun(end.run_id, { data_dir, format: 'json' })).records, 0);
  });
}

test('RF1 retry after a transport deadline counts only the dispatched request', async t => {
  const { site, start } = await setup(t, '/ok', false, { retry_transient_errors: true, retry_base_ms: 1 });
  duringCommit(t, 1, 30000);
  const events = await Array.fromAsync(start());
  const end = events.at(-1).data;
  assert.deepEqual(events.filter(e => e.type === 'attempt_result').map(e => e.data.error?.code), ['TIMEOUT', undefined]);
  assert.equal(end.status, 'success');
  assert.equal(end.counts.attempts, 2);
  assert.equal(end.counts.network_requests, 1);
  assert.equal(site.hits.length, 1);
});

test('RF1 a transport deadline during preparation prevents even reserving a request', async t => {
  const { site, start } = await setup(t);
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  const { pace } = ImpitBackend.prototype;
  t.mock.method(ImpitBackend.prototype, 'pace', async function (...args) {
    await pace.apply(this, args);
    offset += 30000;
  });
  const write = t.mock.method(RunStore.prototype, 'networkRequest');
  const events = await Array.fromAsync(start());
  assert.equal(write.mock.callCount(), 0);
  assert.equal(site.hits.length, 0);
  assert.deepEqual(events.at(-1).data.errors, { TIMEOUT: 1 });
});

test('RF1 a failed counter correction takes priority over expiration', async t => {
  const { site, start } = await setup(t);
  const { put } = RunStore.prototype;
  let reserved = false;
  t.mock.method(RunStore.prototype, 'put', function (key, value) {
    if (key === 'network_requests' && value === 1) reserved = true;
    if (key === 'network_requests' && reserved && value === 0) throw new Error('write failed');
    return put.call(this, key, value);
  });
  duringCommit(t, 1, 120000);
  const events = [];
  await assert.rejects(async () => {
    for await (const event of start()) events.push(event);
  }, { code: 'STORAGE_ERROR' });
  assert.equal(reserved, true);
  assert.equal(site.hits.length, 0);
  assert.equal(events.some(e => ['run_finished', 'run_paused'].includes(e.type)), false);
});

// Fail the ordinary final charge so the next process sees only the commits
// made during the request. No runtime warning is emitted for a page error
// that already has the same code.
for (const variant of ['marked', 'legacy', 'page limit', 'short charge']) {
  test('RF1 recover the last page before timer settlement: ' + variant, async t => {
    const { data_dir, site, start } = await setup(t, '/ok', false, { run_timeout_ms: 15000 });
    const { setElapsed } = RunStore.prototype;
    const fail = t.mock.method(RunStore.prototype, 'setElapsed', function (ms, expired) {
      if (expired) throw new CollectorError('STORAGE_ERROR', 'storage', 'Interrupted settlement');
      return setElapsed.call(this, ms, expired);
    });
    duringCommit(t, 1, 15000);
    const events = [];
    await assert.rejects(async () => {
      for await (const event of start()) events.push(event);
    }, { code: 'STORAGE_ERROR' });
    fail.mock.restore();
    const id = events[0].run_id;
    assert.equal(events.at(-1).type, 'page_result');
    const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'));
    try {
      if (variant === 'marked') {
        assert.equal(db.prepare("SELECT value FROM meta WHERE key='run_timeout'").get()?.value, 'true');
        assert.equal(db.prepare("SELECT value FROM meta WHERE key='elapsed_ms'").get().value, '15000');
      } else {
        db.exec("DELETE FROM meta WHERE key='run_timeout'; UPDATE meta SET value='15000' WHERE key='elapsed_ms'");
        if (variant === 'short charge') db.exec("UPDATE meta SET value='14999' WHERE key='elapsed_ms'");
        if (variant === 'page limit') {
          db.exec(`UPDATE events SET json=json_set(json,'$.data.error.stage','parse')
                     WHERE json_extract(json,'$.type') IN ('attempt_result','page_result');
                   UPDATE jobs SET result=json_set(result,'$.error.stage','parse'),
                     last_attempt=json_set(last_attempt,'$.data.error.stage','parse')`);
        }
      }
    } finally { db.close(); }
    const replay = await Array.fromAsync(resume(id, { data_dir }));
    const end = replay.at(-1).data;
    assert.equal(end.stop_reason, ['marked', 'legacy'].includes(variant) ? 'run_timeout' : 'page_budget');
    assert.deepEqual(replay.map(e => e.type), ['run_resumed', 'run_finished']);
    assert.deepEqual(end.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
    assert.equal(site.hits.length, 0);
  });
}

for (const offset of [-0.125, 0, 0.125]) {
  test(`RF1 dispatch check with deadline offset ${offset} ms never makes another reservation`, t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const charges = [];
    const budget = new TimeBudget({ elapsed: 250, setElapsed: (...args) => charges.push(args) }, 1000);
    try {
      now = 750 + offset;
      if (offset < 0) budget.checkDeadline();
      else assert.throws(() => budget.checkDeadline(), { code: 'BUDGET_EXCEEDED', stage: 'runtime' });
      assert.equal(charges.length, 1);
    } finally { budget.finish(); }
    assert.deepEqual(charges.at(-1), [1000, offset >= 0]);
  });
}
