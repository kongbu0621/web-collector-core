import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { collect, collectMany, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { ResourceScope } from '../dist/core/resource-scope.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = () => new CollectorError('STORAGE_ERROR', 'journal', 'Write failed.');

for (const kind of ['defer', 'own', 'acquire']) {
  for (const mode of ['sync', 'nested', 'reject-twice', 'resolve-throw', 'reject-throw', 'getter', 'promise']) {
    test('RF2a release ' + kind + ' settles once on ' + mode, async () => {
      const scope = new ResourceScope(), fault = storage(), order = [];
      const late = Promise.withResolvers();
      // The pending write must still be observed by the scope even if the
      // dependency has another observer of its own.
      late.promise.catch(() => {});
      let reads = 0, calls = 0;
      const release = () => {
        order.push('release');
        if (mode === 'sync') return true;
        const result = mode === 'promise' ? Promise.resolve() : {};
        return Object.defineProperty(result, 'then', { get() {
          reads++;
          if (mode === 'getter' || mode === 'promise') throw fault;
          return function (resolve, reject) {
            assert.equal(this, result);
            calls++;
            if (mode === 'nested') return resolve(late.promise);
            if (mode === 'resolve-throw') resolve();
            else reject(fault);
            if (mode === 'reject-twice') reject(new Error('second rejection'));
            else throw new Error('after settlement');
          };
        } });
      };
      if (kind === 'defer') scope.defer('session', release);
      if (kind === 'own') scope.own('session', {}, release);
      if (kind === 'acquire') await scope.acquire('session', async () => ({}), release);
      scope.defer('store', () => { order.push('store'); }, 10);
      const closing = scope.close();
      assert.equal(scope.close(), closing);
      if (mode === 'sync' && kind !== 'acquire') assert.deepEqual(order, ['release', 'store']);
      if (mode === 'nested') {
        await tick();
        assert.deepEqual(order, ['release']);
        late.reject(fault);
      }
      const report = await closing;
      assert.deepEqual(report, ['sync', 'resolve-throw'].includes(mode) ? [] : [{ resource: 'session', error: fault }]);
      assert.deepEqual(order, ['release', 'store']);
      assert.equal(reads, Number(mode !== 'sync'));
      assert.equal(calls, Number(!['sync', 'getter', 'promise'].includes(mode)));
    });
  }
}

async function job(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf2-shutdown-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 60000 } });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [site.base + '/ok'] };
  return { data_dir, site, config, request };
}

for (const entry of ['collect', 'resume', 'batch']) {
  for (const mode of ['cancel', 'pause', 'both', 'shared']) {
    test('RF2a shared signal reaches ' + entry + ' on ' + mode, async t => {
      const { data_dir, site, config, request } = await job(t);
      const cancel = new AbortController(), pause = mode === 'shared' ? cancel : new AbortController();
      const host = event => event.stopImmediatePropagation();
      const controllers = new Set([pause, cancel]);
      for (const controller of controllers) controller.signal.addEventListener('abort', host);
      const options = { data_dir, signal: cancel.signal, pause_signal: pause.signal };
      let id;
      if (entry === 'resume') {
        const paused = await Array.fromAsync(collect(request, { data_dir, source: config, pause_signal: AbortSignal.abort() }));
        id = paused.at(-1).run_id;
      }
      const iterator = entry === 'collect' ? collect(request, { ...options, source: config })
        : entry === 'resume' ? resume(id, options) : collectMany([{ request, source: config }], options);
      const events = [];
      for await (const row of iterator) {
        const event = row.event ?? row;
        events.push(event.type);
        if (events.length === 1) {
          id = event.run_id;
          if (mode === 'pause' || mode === 'both') pause.abort();
          if (mode !== 'pause') cancel.abort();
        }
      }
      assert.equal(site.hits.length, 0);
      assert.deepEqual(events, [entry === 'resume' ? 'run_resumed' : 'run_started', mode === 'pause' ? 'run_paused' : 'run_finished']);
      for (const controller of controllers) assert.deepEqual(getEventListeners(controller.signal, 'abort'), [host]);
      const state = await readRun(id, { data_dir });
      assert.equal(state.stop_reason, mode === 'pause' ? 'caller_paused' : 'caller_cancelled');
      assert.equal(state.resumable, mode === 'pause');
      if (state.resumable) {
        assert.equal((await Array.fromAsync(resume(id, { data_dir }))).at(-1).data.status, 'success');
        assert.equal(site.hits.length, 1);
        assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
      }
    });
  }
}

test('RF2a partial shared signal setup removes only the two collector listeners', async t => {
  const { data_dir, site, config, request } = await job(t);
  const signal = new AbortController().signal, pause_signal = new AbortController().signal;
  const host = () => {};
  for (const value of [signal, pause_signal]) value.addEventListener('abort', host);
  const add = pause_signal.addEventListener.bind(pause_signal);
  t.mock.method(pause_signal, 'addEventListener', (...args) => { add(...args); throw new Error('partial setup'); });
  await assert.rejects(collect(request, { data_dir, source: config, signal, pause_signal }).next(), { code: 'INTERNAL_ERROR' });
  for (const value of [signal, pause_signal]) assert.deepEqual(getEventListeners(value, 'abort'), [host]);
  assert.equal(site.hits.length, 0);
});

for (const exit of ['drain', 'return']) {
  test('RF2a ' + exit + ' waits for nested session release before the store', async t => {
    const { data_dir, site, config, request } = await job(t);
    const release = SessionStore.prototype.close, close = RunStore.prototype.close;
    const started = Promise.withResolvers(), write = Promise.withResolvers();
    const order = [];
    write.promise.catch(() => {});
    t.mock.method(SessionStore.prototype, 'close', function () {
      const session = release.call(this);
      return { then(resolve) {
        order.push('session');
        const pending = session.then(() => write.promise);
        pending.catch(() => {});
        resolve(pending);
        started.resolve();
      } };
    });
    t.mock.method(RunStore.prototype, 'close', function () { order.push('store'); return close.call(this); });
    const iterator = collect(request, { data_dir, source: config });
    const { value } = await iterator.next();
    const result = (exit === 'return' ? iterator.return() : Array.fromAsync(iterator)).catch(e => e);
    await started.promise;
    await tick();
    const before = [...order];
    write.reject(storage());
    const outcome = await result;
    t.mock.restoreAll();
    assert.deepEqual(before, ['session']);
    assert.deepEqual(order, ['session', 'store']);
    assert.equal(outcome.code, 'STORAGE_ERROR');
    assert.equal((await readRun(value.run_id, { data_dir })).resumable, true);
    assert.equal((await Array.fromAsync(resume(value.run_id, { data_dir }))).at(-1).data.status, 'success');
    assert.equal(site.hits.length, 1);
    assert.equal((await exportRun(value.run_id, { data_dir, format: 'json' })).records, 1);
  });
}
