import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { CollectorError, validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';

const host = '127.0.0.1';
const config = validateConfig(source({
  mode: 'browser', allowed_hosts: [host, 'fixture.invalid'], limits: { http_timeout_ms: 4000 },
}));

async function fixture(t, authorize, proxy = new GuardProxy(config, authorize)) {
  const target = http.createServer((req, res) => res.end('ok'));
  const connections = [];
  target.on('connection', socket => connections.push(socket));
  target.listen(0, host);
  await once(target, 'listening');
  t.after(async () => {
    const closed = proxy.close();
    assert.equal(proxy.close(), closed);
    await closed;
    assert.equal(proxy.sockets.size, 0);
    assert.equal(proxy.server.listening, false);
    for (const socket of connections) socket.destroy();
    await new Promise(resolve => target.close(resolve));
  });
  await proxy.start();
  const address = new URL(proxy.url);
  function send(method = 'GET', name = host, keep = false) {
    const destination = name + ':' + target.address().port;
    const request = http.request({
      hostname: host, port: address.port, agent: false, method,
      path: method === 'CONNECT' ? destination : 'http://' + destination + '/page',
      headers: { 'proxy-authorization': 'Basic ' + Buffer.from(address.username + ':' + address.password).toString('base64') },
    });
    const result = new Promise(resolve => {
      request.on('error', () => resolve('closed'));
      request.on('response', response => {
        response.on('error', () => resolve('closed'));
        response.on('end', () => resolve(response.statusCode));
        response.resume();
      });
      request.on('connect', (response, socket) => {
        socket.on('error', () => {});
        if (keep && response.statusCode === 200) return resolve(socket);
        socket.destroy();
        resolve(response.statusCode);
      });
    });
    request.end();
    return result;
  }
  function next(bytes = 65536) {
    proxy.last_error = null;
    proxy.beginByteBudget(bytes);
  }
  next();
  return { proxy, send, next, connections, target };
}

function pauseLookup(t, pauseAt = 1, address = host) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = dns.lookup;
  let calls = 0;
  dns.lookup = async (name, ...args) => {
    if (name !== 'fixture.invalid') return original(name, ...args);
    if (++calls === pauseAt) {
      entered.resolve();
      await release.promise;
    }
    return [{ address, family: 4 }];
  };
  syncBuiltinESMExports();
  t.after(() => { release.resolve(); dns.lookup = original; syncBuiltinESMExports(); });
  return { entered: entered.promise, release };
}

async function httpFixture(t, pauseAt) {
  const lookup = pauseLookup(t, pauseAt);
  const hits = [], arrived = Promise.withResolvers();
  const target = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/old' || req.url === '/fast') res.end('done');
    else arrived.resolve(res);
  });
  target.listen(0, host);
  await once(target, 'listening');
  const backend = new ImpitBackend(validateConfig(source({
    allowed_hosts: config.allowed_hosts, respect_robots_txt: true,
    limits: { min_interval_ms: 0, http_timeout_ms: 2000 },
  })));
  t.after(async () => {
    await backend.close();
    target.closeAllConnections();
    await new Promise(resolve => target.close(resolve));
  });
  await backend.start();
  const origin = name => 'http://' + name + ':' + target.address().port;
  return { ...lookup, backend, hits, arrived: arrived.promise, local: origin(host), delayed: origin('fixture.invalid') };
}

for (const stop of ['cancel', 'timeout']) for (const fail of [false, true]) {
  test('RF2b Impit ' + stop + ' releases the old lookup, reject=' + fail, { timeout: 8000 }, async t => {
    const { backend, hits, arrived, local, delayed, entered, release } = await httpFixture(t);
    const control = new AbortController();
    const first = assert.rejects(backend.fetch(delayed + '/old', control.signal, false),
      { code: stop === 'cancel' ? 'CANCELLED' : 'TIMEOUT' });
    await entered;
    if (stop === 'cancel') control.abort();
    await first;
    const pending = backend.fetch(local + '/next', t.signal, false);
    const reply = await arrived;
    if (fail) release.reject(new Error('late lookup')); else release.resolve();
    await turn();
    reply.end('next');
    assert.equal((await pending).text, 'next');
    await backend.close();
    assert.deepEqual(hits, ['/next']);
  });
}

test('RF2b concurrent robots checks keep failures with their own origin', { timeout: 5000 }, async t => {
  const { backend, arrived, local, delayed, entered, release } = await httpFixture(t);
  const pending = backend.ensureRobots(new URL(local), t.signal);
  const reply = await arrived;
  const failing = assert.rejects(backend.ensureRobots(new URL(delayed), t.signal), { code: 'NETWORK_ERROR' });
  await entered;
  release.reject(new Error('failed lookup'));
  await failing;
  reply.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nAllow: /');
  await pending;
});

test('RF2b finishing one HTTP exchange leaves a concurrent same-origin response active', { timeout: 5000 }, async t => {
  const { backend, arrived, local } = await httpFixture(t);
  const pending = backend.fetch(local + '/slow', t.signal, false);
  const reply = await arrived;
  assert.equal((await backend.fetch(local + '/fast', t.signal, false)).text, 'done');
  reply.end('slow');
  assert.equal((await pending).text, 'slow');
});

for (const pauseAt of [1, 2]) for (const cancel of [false, true]) {
  test('RF2b same URL isolates lookup ' + pauseAt + ', cancel=' + cancel, { timeout: 5000 }, async t => {
    const { backend, hits, arrived, delayed, entered, release } = await httpFixture(t, pauseAt);
    const control = new AbortController();
    const url = delayed + '/same';
    const held = () => assert.rejects(backend.fetch(url, control.signal, false),
      { code: cancel ? 'CANCELLED' : 'NETWORK_ERROR' });
    const other = () => backend.fetch(url, t.signal, false);
    let blocked, pending;
    if (pauseAt === 1) {
      blocked = held(); await entered;
      pending = other();
    } else {
      pending = other(); await arrived;
      blocked = held();
    }
    const reply = await arrived;
    await entered;
    if (cancel) {
      control.abort();
      await blocked;
      release.resolve();
    } else {
      release.reject(new Error('one failed lookup'));
      await blocked;
    }
    await turn();
    reply.end('other');
    assert.equal((await pending).text, 'other');
    await backend.close();
    assert.deepEqual(hits, ['/same']);
  });
}

test('RF2b overlapping requests reuse a second listener and close both', { timeout: 5000 }, async t => {
  const { backend, local, arrived } = await httpFixture(t);
  const start = GuardProxy.prototype.start, listeners = new Set();
  t.mock.method(GuardProxy.prototype, 'start', function () {
    listeners.add(this);
    return start.call(this);
  });
  const pending = backend.fetch(local + '/slow', t.signal, false);
  const reply = await arrived;
  for (let i = 0; i < 5; i++) assert.equal((await backend.fetch(local + '/fast', t.signal, false)).text, 'done');
  reply.end('slow');
  await pending;
  assert.equal(listeners.size, 1);
  const closing = backend.close();
  assert.equal(backend.close(), closing);
  await closing;
  for (const proxy of [backend.proxy, ...listeners]) {
    assert.equal(proxy.server.listening, false);
    assert.equal(proxy.sockets.size, 0);
  }
});

test('RF2b a failed second listener is released before returning to the caller', { timeout: 5000 }, async t => {
  const { backend, local, arrived } = await httpFixture(t);
  const start = GuardProxy.prototype.start;
  let extra;
  t.mock.method(GuardProxy.prototype, 'start', async function () {
    extra = this;
    await start.call(this);
    throw new Error('after listening');
  });
  const pending = backend.fetch(local + '/slow', t.signal, false);
  const reply = await arrived;
  const result = await backend.fetch(local + '/fast', t.signal, false).catch(error => error.code);
  reply.end('slow');
  assert.equal((await pending).text, 'slow');
  assert.equal(result, 'NETWORK_ERROR');
  assert.equal(extra.server.listening, false);
  assert.deepEqual(extra.server.eventNames(), []);
});

for (const method of ['GET', 'CONNECT']) for (const fail of [false, true]) {
  test('RF2b late ' + method + ' DNS ' + (fail ? 'failure' : 'success') + ' stays with the old page', { timeout: 5000 }, async t => {
    const { proxy, send, next, connections } = await fixture(t);
    const { entered, release } = pauseLookup(t);
    const pending = send(method, 'fixture.invalid');
    await entered;
    next();
    const current = new CollectorError('TIMEOUT', 'fixture', 'current page');
    proxy.last_error = current;
    if (fail) release.reject(new Error('old lookup')); else release.resolve();
    const result = await pending;
    await turn();
    assert.equal(proxy.last_error, current);
    assert.notEqual(result, 200);
    assert.equal(connections.length, 0);
    next();
    assert.equal(await send(), 200);
    assert.equal(proxy.last_error, null);
  });
}

for (const fail of [false, true]) {
  test('RF2b delayed authorization after handoff, reject=' + fail, { timeout: 5000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const { proxy, send, next, connections } = await fixture(t, async () => {
      entered.resolve();
      await release.promise;
    });
    const pending = send();
    await entered.promise;
    next();
    if (fail) release.reject(new Error('late decision')); else release.resolve();
    const result = await pending;
    assert.equal(proxy.last_error, null);
    assert.notEqual(result, 200);
    assert.equal(connections.length, 0);
  });
}

test('RF2b an older HTTP response cannot consume the next page byte budget', { timeout: 5000 }, async t => {
  const { proxy, send, next, target } = await fixture(t);
  target.removeAllListeners('request');
  const entered = Promise.withResolvers();
  target.on('request', (_req, res) => entered.resolve(res));
  const pending = send();
  const res = await entered.promise;
  next(256);
  res.end('x'.repeat(1024));
  await pending;
  await turn();
  assert.equal(proxy.last_error, null);
  target.removeAllListeners('request');
  target.on('request', (_req, reply) => reply.end('ok'));
  assert.equal(await send(), 200);
  assert.equal(proxy.last_error, null);
});

for (const method of ['GET', 'CONNECT']) {
  test('RF2b a current ' + method + ' lookup failure still belongs to this page', { timeout: 5000 }, async t => {
    const { proxy, send, connections } = await fixture(t);
    const { entered, release } = pauseLookup(t);
    const pending = send(method, 'fixture.invalid');
    await entered;
    release.reject(new Error('lookup'));
    assert.equal(await pending, 502);
    assert.equal(proxy.last_error?.code, 'NETWORK_ERROR');
    assert.equal(connections.length, 0);
  });
}

test('RF2b a current HTTP transfer still enforces the byte limit', { timeout: 5000 }, async t => {
  const { proxy, send, next } = await fixture(t);
  next(1);
  await send();
  assert.equal(proxy.last_error?.code, 'CONTENT_TOO_LARGE');
  next();
  assert.equal(await send(), 200);
  assert.equal(proxy.last_error, null);
});

for (const late of [false, true]) {
  test('RF2b HTTP timeout follows its page, late=' + late, { timeout: 5000 }, async t => {
    const { proxy, send, next, target } = await fixture(t);
    const request = http.request;
    let upstream;
    t.mock.method(http, 'request', function (options, ...args) {
      const operation = request.call(this, options, ...args);
      if (Number(options.port) === target.address().port) upstream = operation;
      return operation;
    });
    target.removeAllListeners('request');
    const ready = once(target, 'request');
    const pending = send();
    await ready;
    if (late) next();
    upstream.emit('timeout');
    await pending;
    assert.equal(proxy.last_error?.code, late ? undefined : 'TIMEOUT');
  });
}

test('RF2b an established tunnel can span pages and charges the active budget', { timeout: 5000 }, async t => {
  const { proxy, send, next, connections } = await fixture(t);
  const client = await send('CONNECT', host, true);
  const [server] = connections;
  for (const payload of ['first', 'second']) {
    next(payload.length);
    const data = once(client, 'data');
    server.write(payload);
    assert.equal(String((await data)[0]), payload);
    assert.equal(proxy.last_error, null);
  }
  const closed = new Promise(resolve => client.once('close', resolve));
  server.write('!');
  await closed;
  assert.equal(proxy.last_error?.code, 'CONTENT_TOO_LARGE');
});

// The page may finish while the guard is still resolving a subresource.
// Keep the browser generation, proxy, DNS wait and page cleanup in the loop.
for (const method of ['GET', 'CONNECT']) for (const timing of ['after close', 'on the next page', 'after navigation failure']) {
  test('RF2b browser retires ' + method + ' lookup ' + timing, { timeout: 5000 }, async t => {
    const noop = async () => {};
    const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' },
      { ensureRobots: noop, pace: noop }, '');
    const g = backend.generation;
    const { send, connections, proxy } = await fixture(t, undefined, g.proxy);
    t.after(() => backend.close());
    const { entered, release } = pauseLookup(t);
    const url = 'http://' + host + '/page';
    let pending, visits = 0;
    const finish = async () => {
      if (timing === 'on the next page') release.reject(new Error('old DNS failure'));
      else release.resolve();
      await pending;
      await turn();
    };
    const newPage = async () => Object.assign(new EventEmitter(), {
      url: () => url, content: async () => '<h1>page</h1>', frames: () => [], close: noop,
      goto: async () => {
        if (++visits === 1) {
          pending = send(method, 'fixture.invalid');
          await entered;
          if (timing === 'after navigation failure') throw new Error('navigation failed');
        } else if (timing === 'on the next page') await finish();
      },
    });
    Object.assign(g, { start: noop, ready: true, browser: { isConnected: () => true },
      context: { newPage, isClosed: () => false, cookies: async () => [], unrouteAll: noop } });
    Object.assign(g.gate, { bind: noop, unbind: noop, idle: noop });
    g.session.save = noop;
    const fetch = () => backend.fetch(url, t.signal);
    if (timing === 'after navigation failure') await assert.rejects(fetch(), { code: 'NETWORK_ERROR' });
    else assert.equal((await fetch()).status, 200);
    if (timing !== 'on the next page') await finish();
    assert.equal(connections.length, 0);
    if (timing === 'after close') assert.notEqual(await send('CONNECT'), 200);
    assert.equal((await fetch()).status, 200);
    assert.equal(connections.length, 0);
    assert.equal(proxy.last_error, null);
    assert.equal(visits, 2);
  });
}

test('Full Chromium rejects background HTTP and CONNECT without charging the active page', { timeout: 10000 }, async t => {
  const noop = async () => {};
  const backend = new BrowserBackend(config, { backend: 'chromium', build: 'chromium-full', version: 'fixture' },
    { ensureRobots: noop, pace: noop }, '');
  const g = backend.generation;
  const { send, target, connections, proxy } = await fixture(t, undefined, g.proxy);
  t.after(() => backend.close());
  const url = 'http://' + host + ':' + target.address().port + '/page';
  const allow = (url, method = 'GET') => backend.authorizeRequest({
    url, method, body_bytes: 0, redirect_count: 0, type: 'Script', main_document: false,
  });
  const observed = [];
  const newPage = async () => Object.assign(new EventEmitter(), {
    url: () => url, content: async () => '<h1>page</h1>', frames: () => [], close: noop,
    goto: async () => {
      // The previous page's grants cannot be used by this page.
      const before = connections.length;
      for (const method of ['GET', 'CONNECT']) {
        observed.push(await send(method), await send(method, 'outside.invalid'));
      }
      await allow(url + '?');
      await allow(url, 'HEAD');
      observed.push(await send(), connections.length - before, proxy.last_error);
      await allow(url);
      observed.push(await send(), await send('CONNECT'));
      await allow(url.replace('http:', 'https:'));
      observed.push(await send('CONNECT'));
      await assert.rejects(allow('http://outside.invalid/page'), { code: 'POLICY_DENIED' });
      observed.push(await send('GET', 'outside.invalid'), proxy.last_error);
    },
  });
  Object.assign(g, { start: noop, ready: true, browser: { isConnected: () => true },
    context: { newPage, isClosed: () => false, cookies: async () => [], unrouteAll: noop } });
  Object.assign(g.gate, { bind: noop, unbind: noop, idle: noop });
  g.session.save = noop;
  for (let i = 0; i < 2; i++) {
    assert.equal((await backend.fetch(url, t.signal)).status, 200);
    assert.deepEqual(observed.splice(0), [403, 403, 403, 403, 403, 0, null, 200, 403, 200, 403, null]);
    // Between pages even a previously unknown origin gets no HTTP reply.
    for (const method of ['GET', 'CONNECT']) {
      assert.equal(await send(method), 'closed');
      assert.equal(await send(method, 'outside.invalid'), 'closed');
    }
    assert.equal(proxy.last_error, null);
  }
});

test('Chromium CONNECT resets during rejection and DNS stay local to the socket', { timeout: 10000 }, async t => {
  const { proxy, send, target, connections, next } = await fixture(t);
  const { entered, release } = pauseLookup(t);
  const reset = client => {
    // Node has detached its HTTP parser by the time CONNECT is emitted.
    assert.doesNotThrow(() => client.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' })));
    assert.equal(client.destroyed, true);
  };
  const rejected = once(proxy.server, 'connect');
  const url = new URL(proxy.url);
  const request = http.request({ hostname: host, port: url.port, method: 'CONNECT',
    path: host + ':' + target.address().port, agent: false });
  request.on('error', () => {});
  request.on('connect', (_response, socket) => socket.destroy());
  request.end();
  reset((await rejected)[1]);
  const waiting = once(proxy.server, 'connect');
  const pending = send('CONNECT', 'fixture.invalid');
  const client = (await waiting)[1];
  await entered;
  reset(client);
  release.resolve();
  assert.equal(await pending, 'closed');
  assert.equal(connections.length, 0);
  assert.equal(proxy.last_error, null);
  next();
  assert.equal(await send('CONNECT'), 200);
});

for (const method of ['GET', 'CONNECT']) for (const denied of [false, true]) {
  const outcome = denied ? 'keeps a denied' : 'ignores a failed';
  test('Chromium ' + outcome + ' ' + method + ' lookup after the client disconnected', { timeout: 5000 }, async t => {
    const { proxy, send, connections } = await fixture(t);
    const { entered, release } = pauseLookup(t, 1, denied ? '127.0.0.2' : host);
    const waiting = once(proxy.server, method === 'GET' ? 'request' : 'connect');
    const pending = send(method, 'fixture.invalid');
    const [, client] = await waiting;
    await entered;
    const closed = once(client, 'close');
    client.destroy();
    await closed;
    assert.equal(await pending, 'closed');
    const earlier = new CollectorError('CONTENT_TOO_LARGE', 'transport', 'Page already over budget.');
    if (denied) release.resolve();
    else {
      if (method === 'CONNECT') proxy.last_error = earlier;
      release.reject(new Error('lookup finished after reset'));
    }
    await turn();
    if (denied) assert.equal(proxy.last_error?.code, 'POLICY_DENIED');
    else assert.equal(proxy.last_error, method === 'CONNECT' ? earlier : null);
    assert.equal(connections.length, 0);
    assert.equal(proxy.page.pending.size, 0);
    assert.equal(await send(method), 200);
  });
}

for (const isolated of [false, true]) for (const stage of ['robots', 'pacing'])
test('Full Chromium never grants a tunnel for ' + (isolated ? 'an isolated descendant' : 'a document') +
  ' removed during ' + stage, { timeout: 5000 }, async t => {
  const noop = async () => {};
  const pageUrl = 'http://' + host + '/page';
  const child = new URL('https://' + host + '/nested');
  const calls = [], grants = [];
  let removed = true, charged = 0, paced = 0;
  const session = () => Object.assign(new EventEmitter(), {
    async send(method, params) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') calls.push([params.requestId, method]);
    },
    detach: noop,
  });
  const protocol = session(), cdp = session();
  let activePage, detached;
  const renderer = {
    page: () => activePage, parentFrame: () => ({}), isDetached: () => false, url: () => 'about:blank',
  };
  const probe = {
    send: async () => ({ frameTree: { frame: { id: 'outer', parentId: 'main' },
      childFrames: detached ? [] : [{ frame: { id: 'nested', parentId: 'outer' } }] } }),
    detach: noop,
  };
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true, newBrowserCDPSession: async () => protocol });
  const policy = at => async url => {
    if (url.href !== child.href) return;
    if (at === 'pacing') paced++;
    await turn();
    if (!removed || at !== stage) return;
    if (isolated) {
      detached = true;
      activePage.emit('framedetached', { parentFrame: () => renderer, isDetached: () => true });
    } else cdp.emit('Page.frameDetached', { frameId: 'nested', reason: 'remove' });
  };
  const backend = new BrowserBackend(config, { backend: 'chromium', build: 'chromium-full', version: 'fixture' }, {
    ensureRobots: policy('robots'), pace: policy('pacing'),
  }, '', () => { charged++; });
  t.after(() => backend.close());
  const context = Object.assign(new EventEmitter(), {
    browser: () => browser, newCDPSession: async target => target === renderer ? probe : cdp,
    cookies: async () => [], isClosed: () => false, unrouteAll: noop,
    newPage: async () => Object.assign(new EventEmitter(), {
      context: () => context, url: () => pageUrl, isClosed: () => false, frames: () => isolated ? [renderer] : [],
      content: async () => '<h1>page</h1>', close: noop,
      async goto() {
        activePage = this;
        detached = false;
        const g = backend.generation;
        grants.push(g.proxy.page.requests);
        cdp.emit('Page.frameAttached', { frameId: isolated ? 'outer' : 'nested', parentFrameId: 'main' });
        protocol.emit('Fetch.requestPaused', { requestId: 'one', frameId: 'nested', resourceType: 'Document',
          request: { method: 'GET', url: child.href } });
        await g.gate.idle();
      },
    }),
  });
  // The first denial interrupts its generation. Let the real backend
  // retire it and supply a new gate and proxy for the positive control.
  const start = async () => {
    const g = backend.generation;
    Object.assign(g, { started: true, ready: true, browser, context });
    await g.gate.attach(browser);
    g.session.save = noop;
  };
  const create = backend.createGeneration.bind(backend);
  backend.createGeneration = () => Object.assign(create(), { start });
  const first = backend.generation;
  first.start = start;
  const fetch = () => backend.fetch(pageUrl, t.signal);
  await assert.rejects(fetch(), { code: 'POLICY_DENIED', stage: 'browser_guard' });
  assert.equal(grants[0].owns('CONNECT', host + ':443'), false);
  assert.equal(paced, stage === 'robots' ? 0 : 1);
  assert.equal(charged, 0);
  assert.equal(backend.network_requests, 0);
  removed = false;
  assert.equal((await fetch()).status, 200);
  assert.notEqual(backend.generation, first);
  assert.equal(grants[1].owns('CONNECT', host + ':443'), true);
  assert.equal(charged, 1);
  assert.equal(backend.network_requests, 1);
  assert.deepEqual(calls, [['one', 'Fetch.failRequest'], ['one', 'Fetch.continueRequest']]);
  await backend.close();
});
