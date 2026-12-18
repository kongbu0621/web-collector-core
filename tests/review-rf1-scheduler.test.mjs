import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BasicCrawler } from '@crawlee/basic';
import { EventType, RequestQueue, serviceLocator, StorageInstanceManager } from '@crawlee/core';
import { collect, collectMany, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

serviceLocator.getConfiguration();
const events = serviceLocator.getEventManager(), globalStores = serviceLocator.getStorageInstanceManager();
const migration = EventType.MIGRATING;
const listeners = () => [...events.listeners(migration)];
const drain = stream => Array.fromAsync(stream);

async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-queue-')), site = await fixture();
  const other = () => {};
  events.on(migration, other);
  t.after(async () => {
    events.off(migration, other);
    await site.close();
    await rm(data_dir, { recursive: true, force: true });
  });
  function job(source_id = 'fixture', path = '/ok') {
    const config = source({ source_id, respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 60000 } });
    return { source: config, request: { source_id, schema_version: '4', seed_urls: [site.base + path] } };
  }
  const start = (options, { source, request } = job()) => collect(request, { data_dir, source, ...options });
  return { data_dir, site, job, start, baseline: listeners() };
}

test('RF1 a pre-aborted run never acquires a scheduler queue', async t => {
  const { start, baseline, site, data_dir } = await setup(t);
  const open = t.mock.method(RequestQueue, 'open');
  const rows = await drain(start({ signal: AbortSignal.abort() }));
  const end = rows.at(-1).data;
  assert.equal(end.stop_reason, 'caller_cancelled');
  assert.equal(open.mock.callCount(), 0);
  assert.equal(site.hits.length, 0);
  assert.deepEqual(listeners(), baseline);
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
});

for (const mode of ['success', 'failure', 'pause', 'cancel', 'return']) {
  test('RF1 scheduler releases the queue before ending on ' + mode, async t => {
    const { start, job, baseline, data_dir } = await setup(t);
    const stop = new AbortController(), options = { [mode === 'pause' ? 'pause_signal' : 'signal']: stop.signal };
    const { appendEvent } = RunStore.prototype;
    const checkpoints = [];
    t.mock.method(RunStore.prototype, 'appendEvent', function (e, ...args) {
      if (e.type === 'run_finished' || e.type === 'run_paused') checkpoints.push(listeners());
      return appendEvent.call(this, e, ...args);
    });
    let id;
    for await (const event of start(options, job('fixture', mode === 'failure' ? '/status/404' : '/ok'))) {
      id = event.run_id;
      if (event.type === 'attempt_started') {
        if (mode === 'return') break;
        if (mode === 'pause' || mode === 'cancel') stop.abort();
      }
    }
    assert.deepEqual(listeners(), baseline);
    assert.deepEqual(checkpoints, [baseline]);
    const state = await readRun(id, { data_dir });
    if (mode === 'pause') {
      assert.equal(state.lifecycle_state, 'paused');
      const resumed = await drain(resume(id, { data_dir }));
      assert.equal(resumed.at(-1).data.status, 'success');
      assert.deepEqual(checkpoints, [baseline, baseline]);
      assert.deepEqual(listeners(), baseline);
    } else {
      assert.equal(state.status, { success: 'success', failure: 'failed' }[mode] ?? 'cancelled');
    }
    await exportRun(id, { data_dir, format: 'json' });
  });
}

test('RF1 a queue waiting for startup sees migration and detaches only its own listener', { timeout: 20000 }, async t => {
  const { start, baseline, data_dir, site } = await setup(t);
  const opened = Promise.withResolvers(), proceed = Promise.withResolvers();
  const { open } = RequestQueue, pause = new AbortController();
  t.mock.method(RequestQueue, 'open', async function (...args) {
    const queue = await open.apply(this, args);
    opened.resolve(queue);
    await proceed.promise;
    return queue;
  });
  const run = drain(start({ pause_signal: pause.signal }));
  let calls = 0;
  const foreign = () => { calls++; };
  events.on(migration, foreign);
  try {
    const queue = await opened.promise;
    const after = () => {};
    events.on(migration, after);
    t.after(() => events.off(migration, after));
    assert.equal(serviceLocator.getEventManager(), events);
    assert.equal(serviceLocator.getStorageInstanceManager(), globalStores);
    assert.equal(listeners().length, baseline.length + 3);
    const fetch = t.mock.method(queue.backend, 'fetchNextRequest', async () => null);
    events.emit(migration);
    await events.waitForAllListenersToComplete();
    assert.equal(calls, 1);
    assert.equal(await queue.fetchNextRequest(), null);
    assert.equal(fetch.mock.callCount(), 0);
    pause.abort();
    proceed.resolve();
    const rows = await run, end = rows.at(-1).data;
    assert.equal(end.stop_reason, 'caller_paused');
    assert.equal(end.counts.attempts, 0);
    assert.equal(site.hits.length, 0);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    assert.deepEqual(listeners(), [...baseline, foreign, after]);
  } finally {
    pause.abort();
    proceed.resolve();
    events.off(migration, foreign);
    await run;
  }
});

test('RF1 closing another run preserves a live queue and the caller cache', { timeout: 20000 }, async t => {
  const { start, baseline, job, site } = await setup(t);
  const first = start()[Symbol.asyncIterator]();
  try {
    let step;
    do { step = await first.next(); } while (!step.done && step.value.type !== 'attempt_started');
    assert.equal(step.done, false);
    const live = listeners();
    assert.ok(live.length > baseline.length);
    const other = await drain(start({}, job('other')));
    assert.equal(other.at(-1).data.status, 'success');
    assert.deepEqual(listeners(), live);
    for await (const event of first) if (event.type === 'run_finished') assert.equal(event.data.status, 'success');
    assert.deepEqual(listeners(), baseline);
    assert.equal(site.hits.length, 2);
  } finally { await first.return(); }
});

test('RF1 batch isolates queue and state caches and clears each after teardown', async t => {
  const { job, baseline, data_dir } = await setup(t);
  const { openStorage, clearCache } = StorageInstanceManager.prototype;
  const caches = new Map(), closed = [];
  t.mock.method(StorageInstanceManager.prototype, 'openStorage', function (cls, ...args) {
    if (!caches.has(this)) caches.set(this, new Set());
    caches.get(this).add(cls.name);
    return openStorage.call(this, cls, ...args);
  });
  t.mock.method(StorageInstanceManager.prototype, 'clearCache', function () {
    closed.push(this);
    return clearCache.call(this);
  });
  const rows = await drain(collectMany([job('one'), job('two'), job('three')], { data_dir }));
  assert.equal(rows.filter(row => row.event.type === 'run_finished' && row.event.data.status === 'success').length, 3);
  assert.equal(caches.has(globalStores), false);
  assert.equal(caches.size, 3);
  for (const [cache, types] of caches) {
    assert.deepEqual(types, new Set(['RequestQueue', 'KeyValueStore']));
    assert.equal(closed.filter(item => item === cache).length, 1);
  }
  assert.deepEqual(listeners(), baseline);
});

for (const fault of ['registration', 'open', 'destroy', 'unsubscribe', 'cache']) {
  test('RF1 scheduler failure at ' + fault + ' preserves recovery and other listeners', async t => {
    const { start, baseline, data_dir, site } = await setup(t);
    let fired = false, listener;
    function fail() {
      fired = true;
      throw new CollectorError('STORAGE_ERROR', 'fixture', 'Injected scheduler failure.');
    }
    const { on, off } = events;
    t.mock.method(events, 'on', function (event, fn) {
      on.call(this, event, fn);
      if (event === migration && !listener) {
        listener = fn;
        if (fault === 'registration') fail();
      }
    });
    if (fault === 'unsubscribe') t.mock.method(events, 'off', function (event, fn) {
      off.call(this, event, fn);
      if (event === migration && fn === listener) fail();
    });
    if (fault === 'cache') {
      const { clearCache } = StorageInstanceManager.prototype;
      t.mock.method(StorageInstanceManager.prototype, 'clearCache', function () {
        clearCache.call(this);
        fail();
      });
    }
    if (fault === 'open' || fault === 'destroy') {
      const target = fault === 'open' ? RequestQueue : BasicCrawler.prototype;
      const original = target[fault];
      t.mock.method(target, fault, async function (...args) {
        await original.apply(this, args);
        fail();
      });
    }
    const rows = [];
    await assert.rejects(async () => {
      for await (const e of start()) rows.push(e);
    }, { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    assert.equal(fired, true);
    assert.deepEqual(listeners(), baseline);
    assert.ok(!rows.some(e => e.type === 'run_finished' || e.type === 'run_paused'));
    const id = rows[0].run_id;
    assert.equal((await readRun(id, { data_dir })).resumable, true);
    const resumed = await drain(resume(id, { data_dir }));
    assert.equal(resumed.at(-1).data.status, 'success');
    assert.equal(site.hits.length, 1);
    assert.deepEqual(listeners(), baseline);
  });
}
