import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { EventEmitter, getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { chromium } from 'playwright';
import { collect, collectMany, CollectorError, exportRun, readRun, resume, validateConfig } from '../dist/index.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { ResourceScope } from '../dist/core/resource-scope.js';
import { RunStore } from '../dist/storage/run-store.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { fixture, source } from './fixture.mjs';

const storage = () => new CollectorError('STORAGE_ERROR', 'journal', 'Failed write.');
const url = 'http://127.0.0.1/page';

test('RF2b completed sockets settle their shutdown waits before proxy close', async t => {
  const proxy = new GuardProxy(validateConfig(source()));
  t.after(() => proxy.close());
  // Observe only promises created synchronously by track(), including the
  // losing branch of a race that would otherwise live until proxy shutdown.
  const pending = new Set();
  let tracking = false, closing = false, late = 0;
  const hook = createHook({
    init(id, type) { if (tracking && type === 'PROMISE') pending.add(id); },
    promiseResolve(id) { if (pending.delete(id) && closing) late++; },
  }).enable();
  try {
    for (let i = 0; i < 32; i++) {
      const socket = new Socket();
      tracking = true;
      try { proxy.track(socket); } finally { tracking = false; }
      socket.destroy();
    }
    await tick();
    assert.equal(proxy.sockets.size, 0);
    assert.equal(proxy.socketWork.entries.length, 0);
    closing = true;
    await proxy.close();
    await tick();
    assert.equal(late, 0);
  } finally { hook.disable(); }
});

test('RF2b proxy waits for active and late sockets even after shutdown starts', async () => {
  const proxy = new GuardProxy(validateConfig(source()));
  const socket = () => Object.assign(new EventEmitter(), { destroys: 0, destroy() { this.destroys++; } });
  const active = socket(), late = socket();
  proxy.track(active);
  proxy.track(active);
  let done = false;
  const closing = proxy.close().then(() => { done = true; });
  proxy.track(late);
  await tick();
  assert.equal(active.destroys, 1);
  assert.equal(late.destroys, 1);
  active.emit('close');
  await tick();
  assert.equal(done, false);
  late.emit('close');
  await closing;
  assert.equal(proxy.sockets.size, 0);
});

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'rf2-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

for (const method of ['acquire', 'task']) {
  for (const kind of ['prototype', 'proxy', 'constructor']) {
    test('RF2a ' + method + ' drains a promise with a broken ' + kind, async () => {
      const owner = new ResourceScope(), error = storage();
      const dependency = () => {
        if (kind === 'prototype') return Object.create(Promise.prototype);
        if (kind === 'proxy') return new Proxy(Promise.resolve(), {});
        return Object.defineProperty(Promise.resolve(), 'constructor', { get() { throw error; } });
      };
      const work = method === 'acquire'
        ? owner.acquire('dependency', dependency, () => assert.fail('no value acquired'))
        : owner.task('dependency', dependency);
      const outcome = work?.catch(e => e);
      const report = await Promise.race([owner.close(), tick('pending')]);
      assert.notEqual(report, 'pending');
      assert.deepEqual(report.map(item => item.resource), method === 'task' ? ['dependency'] : []);
      const failure = method === 'task' ? report[0].error : await outcome;
      if (kind === 'constructor') assert.equal(failure, error);
      else assert.ok(failure instanceof TypeError);
    });
  }

  for (const kind of ['getter', 'call', 'promise', 'synchronous']) {
    test('RF2a ' + method + ' settles a dependency with ' + kind + ' return', async () => {
      const owner = new ResourceScope(), error = storage(), released = [];
      let reads = 0, closing;
      function dependency() {
        closing = owner.close();
        if (kind === 'synchronous') return 42;
        const result = kind === 'promise' ? Promise.resolve() : {};
        return Object.defineProperty(result, 'then', { get() {
          reads++;
          if (kind !== 'call') throw error;
          return () => { throw error; };
        } });
      }
      const work = method === 'acquire'
        ? owner.acquire('dependency', dependency, value => { released.push(value); })
        : owner.task('dependency', dependency);
      const outcome = work?.catch(e => e);
      assert.equal(owner.close(), closing);
      const report = await Promise.race([closing, tick('pending')]);
      assert.notEqual(report, 'pending');
      assert.deepEqual(report, method === 'task' && kind !== 'synchronous' ? [{ resource: 'dependency', error }] : []);
      assert.equal(reads, kind === 'synchronous' ? 0 : 1);
      if (method === 'acquire') {
        if (kind === 'synchronous') assert.match((await outcome).message, /owner began closing/);
        else assert.equal(await outcome, error);
      }
      assert.deepEqual(released, method === 'acquire' && kind === 'synchronous' ? [42] : []);
    });
  }
}

async function job(t) {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 60000 } });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [site.base + '/ok'] };
  return { data_dir, site, request, config };
}

for (const entry of ['collect', 'resume', 'batch']) {
  for (const cut of ['start', 'record_committed', 'page_result']) {
    test('RF2a ' + entry + ' early return reports a session release failure at ' + cut, async t => {
      const { data_dir, site, request, config } = await job(t);
      const cancel = new AbortController(), pause = new AbortController();
      const options = { data_dir, signal: cancel.signal, pause_signal: pause.signal };
      let id;
      if (entry === 'resume') {
        const paused = await Array.fromAsync(collect(request, { data_dir, source: config, pause_signal: AbortSignal.abort() }));
        id = paused.at(-1).run_id;
      }
      const reader = entry === 'collect' ? collect(request, { ...options, source: config })
        : entry === 'resume' ? resume(id, options) : collectMany([{ request, source: config }], options);
      const { close } = SessionStore.prototype;
      let calls = 0;
      t.mock.method(SessionStore.prototype, 'close', async function () {
        await close.call(this);
        calls++;
        throw new Error('private release details');
      });
      const expected = cut === 'start' ? (entry === 'resume' ? 'run_resumed' : 'run_started') : cut;
      const seen = [];
      await assert.rejects(async () => {
        for await (const row of reader) {
          const event = row.event ?? row;
          id = event.run_id;
          seen.push(event.type);
          if (event.type === expected) break;
        }
      }, error => {
        assert.equal(error.code, 'INTERNAL_ERROR');
        assert.equal(error.stage, 'runtime');
        assert.doesNotMatch(JSON.stringify(error.toJSON()), /private release details/);
        return true;
      });
      t.mock.restoreAll();
      assert.equal(seen.at(-1), expected);
      assert.equal(calls, 1);
      for (const controller of [cancel, pause]) assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      const state = await readRun(id, { data_dir });
      assert.equal(state.resumable, true);
      assert.equal(state.lifecycle_state, 'running');
      const result = await Array.fromAsync(resume(id, { data_dir }));
      assert.equal(result.at(-1).data.status, 'success');
      assert.equal(site.hits.length, 1);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    });
  }
}

for (const failure of ['first', 'both', 'storage']) {
  test('RF2a batch preserves release errors with a pending next on ' + failure, { timeout: 20000 }, async t => {
    const { data_dir, site, request, config } = await job(t);
    const jobs = ['one', 'two'].map(source_id => ({
      source: { ...config, source_id }, request: { ...request, source_id },
    }));
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
    const { open, close } = SessionStore.prototype;
    const sessions = new Map(), ids = new Map(), released = [];
    t.mock.method(SessionStore.prototype, 'open', async function (root, source, ...rest) {
      await open.call(this, root, source, ...rest);
      sessions.set(this, source.source_id);
      if (sessions.size === jobs.length) entered.resolve();
      await proceed.promise;
    });
    t.mock.method(SessionStore.prototype, 'close', async function () {
      await close.call(this);
      const name = sessions.get(this);
      released.push(name);
      if (failure === 'storage' && name === 'two') throw storage();
      if (failure !== 'first' || name === ids.keys().next().value) throw new Error('session failure');
    });
    const reader = collectMany(jobs, { data_dir });
    try {
      for (const _ of jobs) {
        const { value } = await reader.next();
        assert.equal(value.event.type, 'run_started');
        ids.set(value.source_id, value.event.run_id);
      }
      // The first source has an outstanding next(). The second is still at
      // yield. Hold both in open until batch cancellation reaches both.
      await entered.promise;
      const result = reader.return().catch(e => e);
      await tick();
      proceed.resolve();
      const error = await result;
      assert.equal(error.code, failure === 'storage' ? 'STORAGE_ERROR' : 'INTERNAL_ERROR');
      const expected = failure === 'first' ? ['INTERNAL_ERROR']
        : ['INTERNAL_ERROR', failure === 'both' ? 'INTERNAL_ERROR' : 'STORAGE_ERROR'];
      assert.deepEqual(error.cause.errors.map(e => e.code), expected);
    } finally {
      proceed.resolve();
      await reader.return();
      t.mock.restoreAll();
    }
    assert.deepEqual(released.sort(), ['one', 'two']);
    assert.equal(site.hits.length, 0);
    for (const [name, id] of ids) {
      const state = await readRun(id, { data_dir });
      const failed = failure !== 'first' || name === ids.keys().next().value;
      assert.equal(state.lifecycle_state, failed ? 'running' : 'cancelled');
      assert.equal(state.resumable, failed);
      if (failed) assert.equal((await Array.fromAsync(resume(id, { data_dir }))).at(-1).data.status, 'success');
    }
    assert.equal(site.hits.length, failure === 'first' ? 1 : 2);
  });
}

test('RF2a store close storage failure outranks session cleanup during iterator return', async t => {
  const { data_dir, request, config } = await job(t);
  const order = [];
  for (const [type, name] of [[SessionStore, 'session'], [RunStore, 'run']]) {
    const { close } = type.prototype;
    t.mock.method(type.prototype, 'close', async function () {
      await close.call(this);
      order.push(name);
      throw name === 'session' ? new Error('session') : storage();
    });
  }
  const reader = collect(request, { data_dir, source: config });
  const { value } = await reader.next();
  await assert.rejects(reader.return(), { code: 'STORAGE_ERROR', stage: 'journal' });
  assert.deepEqual(order, ['session', 'run']);
  t.mock.restoreAll();
  assert.equal((await readRun(value.run_id, { data_dir })).resumable, true);
});

test('RF2a return after a committed ending reports store failure and preserves the ending', async t => {
  const { data_dir, request, config } = await job(t);
  const { close } = RunStore.prototype;
  t.mock.method(RunStore.prototype, 'close', async function () {
    await close.call(this);
    throw new Error('failed final release');
  });
  let end;
  await assert.rejects(async () => {
    for await (const event of collect(request, { data_dir, source: config })) {
      if (event.type === 'run_finished') { end = event; break; }
    }
  }, { code: 'INTERNAL_ERROR' });
  t.mock.restoreAll();
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end.data);
});

async function fakePage(t, onRequest = () => {}) {
  const config = validateConfig(source({ mode: 'browser', respect_robots_txt: false }));
  const files = { backend: 'chromium', build: 'chromium-headless', version: 'fixture', executable: '/fixture' };
  const backend = new BrowserBackend(config, files, { ensureRobots: async () => {}, pace: async () => {} },
    await directory(t), onRequest);
  const generation = backend.generation;
  const page = Object.assign(new EventEmitter(), {
    goto: async () => {}, url: () => url, content: async () => '<h1>ok</h1>', frames: () => [], close: async () => {},
  });
  Object.assign(generation.gate, { bind: async () => {}, unbind: async () => {}, idle: async () => {} });
  Object.assign(generation, {
    start: async () => {},
    context: { newPage: async () => page, cookies: async () => [], unrouteAll: async () => {} },
  });
  t.after(() => backend.close());
  const control = new AbortController();
  return { backend, generation, page, control, fetch: () => backend.fetch(url, control.signal) };
}

for (const stage of ['second-report', 'closing-page', 'draining', 'proxy', 'request', 'proxy-pace', 'cancel']) {
  test('RF2a browser preserves a storage error reported during ' + stage, async t => {
    const error = storage();
    const { backend, generation, page, control, fetch } = await fakePage(t, () => { throw error; });
    let closing = false, reported = false;
    generation.gate.unbind = async () => { closing = true; };
    generation.gate.idle = async () => {
      if (closing && stage === 'draining') backend.guardFailure?.(error);
    };
    page.close = async () => {
      if (stage === 'closing-page') backend.guardFailure?.(error);
      if (stage === 'proxy') generation.proxy.last_error = error;
    };
    page.goto = async () => {
      if (stage === 'second-report') {
        backend.guardFailure(new CollectorError('NETWORK_ERROR', 'fixture', 'Navigation failed.'));
        backend.guardFailure(error);
      }
      if (stage === 'cancel') { control.abort(); backend.guardFailure(error); }
      if (stage === 'request' || stage === 'proxy-pace') {
        // A page can be unbound before the transport relays the rejected write.
        // The page must retain the error independently of that notification.
        backend.policy.pace = async () => { throw error; };
        const sent = stage === 'request'
          ? backend.authorizeRequest({ url, type: 'Document', method: 'GET', redirect_count: 0, body_bytes: 0 })
          : generation.proxy.authorize(new URL(url), {});
        await assert.rejects(sent, e => { reported = e === error; return true; });
      }
    };
    await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: 'journal' });
    if (stage === 'request' || stage === 'proxy-pace') assert.equal(reported, true);
    assert.deepEqual(page.eventNames(), []);
    assert.equal(backend.guardFailure, undefined);
    assert.equal(backend.requestSignal, undefined);
  });
}

test('RF2a late ordinary callback cannot replace the earlier page result', async t => {
  const { backend, page, fetch } = await fakePage(t);
  page.close = async () => backend.guardFailure?.(new CollectorError('NETWORK_ERROR', 'fixture', 'Unbound.'));
  assert.equal((await fetch()).status, 200);
});

test('RF2a first page storage failure survives a second write failure during release', async t => {
  const { backend, page, fetch } = await fakePage(t);
  page.goto = async () => { throw storage(); };
  page.close = async () => backend.guardFailure?.(new CollectorError('STORAGE_ERROR', 'later', 'Late failure.'));
  await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: 'journal' });
});

function failAfterOn(target, event) {
  const on = target.on;
  target.on = function (name, listener) {
    on.call(this, name, listener);
    if (name === event) throw new Error('partial registration');
    return this;
  };
}

for (const event of ['response', 'crash', 'download', 'dialog']) {
  test('RF2a removes partially registered page ' + event + ' listener', async t => {
    const { page, fetch } = await fakePage(t);
    const foreign = () => {};
    page.on(event, foreign);
    failAfterOn(page, event);
    await assert.rejects(fetch(), { code: 'BROWSER_CRASH' });
    assert.deepEqual(page.eventNames(), [event]);
    assert.deepEqual(page.listeners(event), [foreign]);
  });
}

for (const event of ['Fetch.requestPaused', 'Page.frameAttached', 'Page.frameDetached', 'off']) {
  test('RF2a protocol listener cleanup continues on partial ' + event, async () => {
    const gate = new BrowserRequestGate('chromium', async () => {}, () => {});
    let detached = 0;
    const session = Object.assign(new EventEmitter(), {
      send: async () => ({ frameTree: { frame: { id: 'root' } } }), detach: async () => { detached++; },
    });
    const browser = { isConnected: () => true, newBrowserCDPSession: async () => session };
    const page = { isClosed: () => false, context: () => ({ browser: () => browser, newCDPSession: async () => session }) };
    if (event === 'off') {
      session.off = function (name, listener) {
        EventEmitter.prototype.off.call(this, name, listener);
        if (name === 'Page.frameAttached') throw new Error('partial release');
        return this;
      };
      await gate.bind(page, new AbortController().signal);
      await assert.rejects(gate.close(), { code: 'INTERNAL_ERROR' });
    } else {
      failAfterOn(session, event);
      await assert.rejects(event === 'Fetch.requestPaused' ? gate.attach(browser) : gate.bind(page, new AbortController().signal),
        /partial registration/);
      await gate.close();
    }
    assert.equal(detached, 1);
    assert.deepEqual(session.eventNames(), []);
  });
}

for (const event of ['page', 'close', 'off']) {
  test('RF2a context listener cleanup continues on partial ' + event, async t => {
    const files = { backend: 'chromium', build: 'chromium-headless', version: 'fixture', executable: '/fixture' };
    const backend = new BrowserBackend(validateConfig(source({ mode: 'browser' })), files, {}, await directory(t));
    const generation = backend.generation;
    Object.assign(generation.session, { open: async () => {} });
    Object.assign(generation.gate, { prepare: async () => {}, attach: async () => {} });
    Object.assign(generation.proxy, { url: 'http://127.0.0.1:1', start: async () => {} });
    const context = Object.assign(new EventEmitter(), { close: async () => {}, isClosed: () => false, routeWebSocket: async () => {} });
    const browser = { version: () => files.version, isConnected: () => true, close: async () => {}, newContext: async () => context };
    t.mock.method(chromium, 'launch', async () => browser);
    if (event === 'off') {
      context.off = function (name, listener) {
        EventEmitter.prototype.off.call(this, name, listener);
        if (name === 'page') throw new Error('partial release');
        return this;
      };
      await backend.start(new AbortController().signal);
      await assert.rejects(backend.close(), { code: 'INTERNAL_ERROR' });
    } else {
      failAfterOn(context, event);
      await assert.rejects(backend.start(new AbortController().signal), { code: 'NETWORK_ERROR' });
      await backend.close();
    }
    assert.deepEqual(context.eventNames(), []);
  });
}
