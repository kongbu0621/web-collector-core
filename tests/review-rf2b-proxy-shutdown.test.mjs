import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import { getEventListeners, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as turn } from 'node:timers/promises';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { CollectorError, validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';

const host = '127.0.0.1';
const config = validateConfig(source({
  allowed_hosts: [host, 'fixture.invalid'], respect_robots_txt: true,
  limits: { min_interval_ms: 0, http_timeout_ms: 4000 },
}));
const failure = code => new CollectorError(code, 'fixture', 'injected failure');
const options = { timeout: 8000 };

function released(proxy) {
  assert.equal(proxy.server.listening, false);
  assert.equal(proxy.sockets.size, 0);
  assert.deepEqual(proxy.server.eventNames(), []);
}

async function heldLookup(t, hold) {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const active = Promise.withResolvers(), hits = [];
  const target = http.createServer((request, response) => {
    hits.push(request.url);
    if (request.url === '/active') active.resolve(response);
    else if (request.url === '/redirect') response.writeHead(302, { location: '/done' }).end();
    else response.end('ok');
  });
  target.listen(0, host);
  await once(target, 'listening');
  const original = dns.lookup;
  let index = 0;
  dns.lookup = async (name, ...args) => {
    if (name !== 'fixture.invalid') return original(name, ...args);
    if (++index === hold) {
      entered.resolve();
      await resume.promise;
    }
    return [{ address: host, family: 4 }];
  };
  syncBuiltinESMExports();
  const backend = new ImpitBackend(config);
  t.after(async () => {
    resume.resolve();
    dns.lookup = original;
    syncBuiltinESMExports();
    await backend.close();
    target.closeAllConnections();
    await new Promise(resolve => target.close(resolve));
  });
  await backend.start();
  const url = 'http://fixture.invalid:' + target.address().port;
  return { backend, url, entered: entered.promise, active: active.promise, resume, hits };
}

for (const hold of [1, 2]) {
  test('RF2b stop all listeners before joining lookup ' + hold, options, async t => {
    const { backend, url, entered, active, resume, hits } = await heldLookup(t, hold);
    const proxies = [backend.proxy];
    const start = GuardProxy.prototype.start;
    t.mock.method(GuardProxy.prototype, 'start', function () {
      proxies.push(this);
      return start.call(this);
    });
    const pending = [];
    for (const path of hold === 1 ? ['/held', '/active'] : ['/active', '/held']) {
      pending.push(assert.rejects(backend.fetch(url + path, t.signal, false), { code: 'CANCELLED' }));
      await (path === '/held' ? entered : active);
    }
    assert.equal((await backend.fetch(url + '/redirect', t.signal, false)).text, 'ok');
    assert.equal(proxies.length, 3);
    let done = false;
    const closing = backend.close();
    assert.equal(backend.close(), closing);
    void closing.then(() => { done = true; });
    await turn();
    const listening = proxies.map(proxy => proxy.server.listening);
    assert.equal(done, false);
    resume.resolve();
    await Promise.all([closing, ...pending]);
    assert.deepEqual(listening, [false, false, false]);
    assert.deepEqual(hits, ['/active', '/redirect', '/done']);
    for (const proxy of proxies) released(proxy);
    assert.equal(backend.operations.size, 0);
    assert.equal(backend.idle.length, 0);
  });
}

test('RF2b abort stops a delayed lookup before native fetch settles and keeps its origin reserved', options, async t => {
  const { backend, url, entered, resume, hits } = await heldLookup(t, 1);
  const client = backend.client;
  const finish = Promise.withResolvers();
  // Model a native client that takes time to observe abort. The proxy owns
  // the pending DNS callback independently of the native response.
  backend.client = { fetch: async (url, init) => {
    try { return await client.fetch(url, { ...init, signal: undefined }); }
    finally { await finish.promise; }
  } };
  const controller = new AbortController();
  const pending = assert.rejects(backend.fetch(url + '/old', controller.signal, false), { code: 'CANCELLED' });
  await entered;
  controller.abort();
  const reserved = backend.proxy.exchanges.has(new URL(url).origin);
  resume.resolve();
  await turn();
  backend.client = client;
  try { assert.equal((await backend.fetch(url + '/redirect', t.signal, false)).text, 'ok'); }
  finally { finish.resolve(); }
  await pending;
  assert.equal(reserved, true);
  assert.deepEqual(hits, ['/redirect', '/done']);
  assert.equal(backend.proxy.exchanges.size, 0);
  assert.equal((await backend.fetch(url + '/next', t.signal, false)).text, 'ok');
});

const url = new URL('http://' + host + '/');
// Reserving the primary origin forces the same acquisition used by concurrent
// robots and content requests, without starting a second network operation.
async function occupied(t) {
  const backend = new ImpitBackend(config);
  await backend.start();
  const transfer = backend.proxy.openExchange(url, t.signal);
  t.after(() => transfer.close());
  return backend;
}

for (const extra of [false, true]) for (const stage of ['listen', 'client']) {
  test('RF2b startup rolls back ' + stage + ', extra=' + extra, options, async t => {
    const backend = extra ? await occupied(t) : new ImpitBackend(config);
    t.after(() => backend.close());
    let proxy, closes = 0;
    const start = GuardProxy.prototype.start;
    t.mock.method(GuardProxy.prototype, 'start', async function () {
      proxy = this;
      const close = this.close.bind(this);
      this.close = () => { closes++; return close(); };
      await start.call(this);
      if (stage === 'listen') throw failure('CAPABILITY_UNAVAILABLE');
    });
    if (stage === 'client') backend.createClient = () => { throw failure('CAPABILITY_UNAVAILABLE'); };
    const result = extra ? backend.fetch(url.href, t.signal, false) : backend.start();
    if (!extra) assert.equal(backend.start(), result);
    await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE' });
    released(proxy);
    assert.equal(backend.network_requests, 0);
    await backend.close();
    assert.equal(closes, 1);
  });
}

for (const mode of ['caller', 'dispatch', 'backend']) {
  test('RF2b ' + mode + ' stop interrupts an extra listener still starting', options, async t => {
    const backend = await occupied(t);
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const start = GuardProxy.prototype.start;
    let clients = 0, closes = 0;
    const create = backend.createClient.bind(backend);
    backend.createClient = proxy => { clients++; return create(proxy); };
    t.mock.method(GuardProxy.prototype, 'start', async function () {
      const close = this.close.bind(this);
      this.close = () => { closes++; return close(); };
      await start.call(this);
      entered.resolve(this);
      await finish.promise;
    });
    t.after(async () => { finish.resolve(); await backend.close(); });
    const controller = new AbortController();
    const pending = assert.rejects(mode === 'dispatch'
      ? backend.ensureRobots(url, t.signal, controller.signal)
      : backend.fetch(url.href, controller.signal, false), { code: 'CANCELLED' });
    const proxy = await entered.promise;
    if (mode === 'backend') void backend.close(); else controller.abort();
    await turn();
    const interrupted = !proxy.server.listening;
    finish.resolve();
    await pending;
    assert.equal(interrupted, true);
    assert.equal(clients, 0);
    assert.equal(backend.network_requests, 0);
    assert.equal(backend.idle.length, 0);
    await backend.close();
    assert.equal(closes, 1);
    released(proxy);
  });
}

for (const timing of ['during', 'after']) {
  test('RF2b cancel ' + timing + ' client construction leaves only usable transports', options, async t => {
    const { backend, url, hits } = await heldLookup(t, 0);
    const held = backend.proxy.openExchange(new URL(url), t.signal);
    t.after(() => held.close());
    const controller = new AbortController();
    const create = backend.createClient.bind(backend);
    backend.createClient = proxy => {
      const client = create(proxy);
      if (timing === 'during') controller.abort();
      else queueMicrotask(() => controller.abort());
      return client;
    };
    await assert.rejects(backend.fetch(url + '/cancel', controller.signal, false), { code: 'CANCELLED' });
    backend.createClient = create;
    assert.equal(backend.network_requests, 0);
    assert.equal((await backend.fetch(url + '/next', t.signal, false)).text, 'ok');
    assert.deepEqual(hits, ['/next']);
    assert.equal(backend.idle.length, 1);
    assert.equal(backend.idle[0].proxy.server.listening, true);
  });
}

test('RF2b successful rollbacks do not accumulate release registrations', options, async t => {
  const backend = await occupied(t);
  t.after(() => backend.close());
  const before = backend.owner.entries.length;
  const start = GuardProxy.prototype.start;
  let attempts = 0;
  t.mock.method(GuardProxy.prototype, 'start', async function () {
    await start.call(this);
    attempts++;
    throw new Error('after listen');
  });
  for (let i = 0; i < 16; i++) await assert.rejects(backend.fetch(url.href, t.signal, false), { code: 'NETWORK_ERROR' });
  assert.equal(attempts, 16);
  assert.equal(backend.owner.entries.length, before);
  assert.equal(backend.proxies.size, 1);
  assert.equal(backend.idle.length, 0);
});

for (const state of ['completed', 'aborted', 'pre-aborted']) {
  test('RF2b repeated release leaves the next owner intact, first ' + state, async () => {
    const proxy = new GuardProxy(config);
    const controller = new AbortController();
    if (state === 'pre-aborted') controller.abort();
    const first = proxy.openExchange(url, controller.signal);
    if (state === 'aborted') controller.abort();
    assert.equal(proxy.exchanges.get(url.origin).closed, state !== 'completed');
    first.close();
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    const current = proxy.openExchange(url, new AbortController().signal);
    controller.abort();
    first.close();
    assert.equal(proxy.exchanges.get(url.origin).closed, false);
    current.close();
    assert.equal(proxy.exchanges.size, 0);
    await proxy.close();
  });
}

for (const second of ['NETWORK_ERROR', 'STORAGE_ERROR']) {
  test('RF2b reverse completion preserves release order with ' + second, options, async t => {
    const backend = await occupied(t);
    const resume = Promise.withResolvers(), order = [];
    const primaryClose = backend.proxy.close.bind(backend.proxy);
    backend.proxy.close = async () => {
      await primaryClose();
      await resume.promise;
      order.push('primary');
      throw failure('TIMEOUT');
    };
    backend.createClient = proxy => {
      const close = proxy.close.bind(proxy);
      proxy.close = async () => {
        await close();
        order.push('extra');
        throw failure(second);
      };
      return { fetch: async () => new Response('done') };
    };
    assert.equal((await backend.fetch(url.href, t.signal, false)).text, 'done');
    const closing = backend.close();
    await turn();
    resume.resolve();
    await assert.rejects(closing, error => {
      assert.equal(error.code, second === 'STORAGE_ERROR' ? second : 'TIMEOUT');
      assert.deepEqual(error.cause.errors.map(item => item.code), ['TIMEOUT', second]);
      return true;
    });
    assert.deepEqual(order, ['extra', 'primary']);
    assert.equal(backend.close(), closing);
    assert.equal(backend.client, undefined);
    assert.equal(backend.idle.length, 0);
  });
}

for (const [primary, cleanup, expected] of [
  ['NETWORK_ERROR', 'STORAGE_ERROR', 'STORAGE_ERROR'],
  ['STORAGE_ERROR', 'NETWORK_ERROR', 'STORAGE_ERROR'],
  ['TIMEOUT', 'NETWORK_ERROR', 'TIMEOUT'],
]) {
  test('RF2b rollback reports ' + primary + ' with ' + cleanup, options, async t => {
    const backend = await occupied(t);
    let closes = 0;
    const start = GuardProxy.prototype.start;
    t.mock.method(GuardProxy.prototype, 'start', async function () {
      await start.call(this);
      const close = this.close.bind(this);
      this.close = async () => { closes++; await close(); throw failure(cleanup); };
      throw failure(primary);
    });
    const observed = await backend.fetch(url.href, t.signal, false).catch(error => error.code);
    const closing = backend.close();
    assert.equal(backend.close(), closing);
    await assert.rejects(closing, { code: cleanup });
    assert.equal(observed, expected);
    assert.equal(closes, 1);
    released(backend.proxy);
  });
}
