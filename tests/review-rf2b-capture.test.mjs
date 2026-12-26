import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import dns from 'node:dns/promises';
import { BrowserBackend } from '../dist/backends/browser.js';
import { CollectorError, validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';

const host = '127.0.0.1';
const url = 'http://' + host + '/page';
const noop = async () => {};
const options = { timeout: 8000 };
const error = code => new CollectorError(code, 'fixture', 'fixture');

function fixture(t, { screenshot = false, deadline = 5000, actions = [], wait = false, engine = 'chromium' } = {}) {
  const config = validateConfig(source({
    mode: engine === 'chromium' ? 'browser' : 'stealth', respect_robots_txt: false, allowed_hosts: [host, 'fixture.invalid'],
    limits: { max_response_bytes: 1024, browser_timeout_ms: deadline, http_timeout_ms: 4000 },
    browser: { actions, auth_selector: '#login', ...(wait ? { wait_selector: '#result' } : {}) },
    ...(screenshot ? { evidence: { screenshot: true, max_files: 2, max_bytes: 4096, retain_seconds: 60 } } : {}),
  }));
  const delays = [], steps = [];
  const backend = new BrowserBackend(config, { backend: engine, version: 'fixture' },
    { ensureRobots: noop, pace: noop }, '', undefined, delay => delays.push(delay));
  const g = backend.generation;
  const control = new AbortController();
  const main = {}, hooks = {};
  let current = url, contents = 0, markers = 0;
  async function step(name) {
    steps.push(name);
    await hooks[name]?.();
  }
  const page = Object.assign(new EventEmitter(), {
    mainFrame: () => main, url: () => current, goto: () => step('goto'), close: () => step('close'),
    locator: () => ({
      count: async () => { await step(++markers === 1 ? 'initial marker' : 'final marker'); return 0; },
      click: () => step('click'),
      first: () => ({ waitFor: () => step('selector') }),
    }),
    content: async () => {
      await step(++contents === 1 ? 'initial DOM' : 'final DOM');
      return '<h1>Fixture</h1>';
    },
    screenshot: async () => { await step('screenshot'); return Buffer.from('fixture'); },
    isClosed: () => false,
    frames: () => [{ url: () => current, isDetached: () => false, evaluate: async () => { await step('frame'); return null; } }],
  });
  Object.assign(g, {
    start: noop, ready: true, browser: Object.assign(new EventEmitter(), { isConnected: () => true }),
    context: Object.assign(new EventEmitter(), { newPage: async () => page, isClosed: () => false, unrouteAll: noop,
      cookies: async () => { await step('cookies'); return []; } }),
  });
  Object.assign(g.gate, { bind: noop, unbind: noop, idle: noop });
  g.session.save = () => step('save');
  const fetch = () => backend.fetch(url, control.signal);
  const response = (status, frame = main) => page.emit('response', {
    status: () => status, frame: () => frame, url: () => current,
    request: () => ({ isNavigationRequest: () => true }),
    headers: () => ({ 'content-type': 'text/html', 'retry-after': '15' }),
  });
  const move = next => { current = next; };
  t.after(async () => {
    await backend.close();
    assert.equal(g.proxy.server.listening, false);
    assert.equal(g.proxy.sockets.size, 0);
  });
  return { backend, control, proxy: g.proxy, steps, hooks, fetch, page, response, move, main, delays };
}

async function loopback(t, proxy) {
  let connections = 0;
  const server = http.createServer((_request, response) => response.end('x'.repeat(2048)));
  server.on('connection', () => { connections++; });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await proxy.start();
  const address = new URL(proxy.url);
  const send = (method, name) => new Promise(resolve => {
    const target = name + ':' + server.address().port;
    const req = http.request({
      hostname: host, port: address.port, agent: false, method,
      path: method === 'GET' ? 'http://' + target + '/asset' : target,
      headers: { 'proxy-authorization': 'Basic ' + Buffer.from(address.username + ':' + address.password).toString('base64') },
    });
    req.on('error', () => resolve('closed'));
    req.on('response', res => {
      res.on('error', () => resolve('closed'));
      res.on('end', () => resolve(res.statusCode));
      res.resume();
    });
    req.on('connect', (res, socket) => {
      socket.on('error', () => {});
      socket.destroy();
      resolve(res.statusCode);
    });
    req.end();
  });
  return { send, connections: () => connections };
}

// Keep the navigation promise alive after abort. Closing the browser process
// need not settle goto before the outstanding resolver returns.
for (const method of ['GET', 'CONNECT']) for (const stop of [
  'cancel', 'pause', 'deadline', 'close', 'crash', 'page loss', 'context loss', 'browser loss',
]) {
  test('RF2b ' + stop + ' during navigation stops pending ' + method, options, async t => {
    const f = fixture(t, { deadline: stop === 'deadline' ? 1000 : 5000 });
    const { send, connections } = await loopback(t, f.proxy);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const original = dns.lookup;
    dns.lookup = async (name, ...args) => {
      if (name !== 'fixture.invalid') return original(name, ...args);
      entered.resolve();
      await release.promise;
      return [{ address: host, family: 4 }];
    };
    syncBuiltinESMExports();
    t.after(() => { release.resolve(); dns.lookup = original; syncBuiltinESMExports(); });
    let result;
    f.hooks.goto = async () => {
      const pending = send(method, 'fixture.invalid');
      await entered.promise;
      if (stop === 'cancel') f.control.abort();
      if (stop === 'pause') f.control.abort(error('PAUSED'));
      if (stop === 'deadline') await once(f.backend.requestSignal, 'abort');
      if (stop === 'close') void f.backend.close();
      if (stop === 'crash') f.page.emit('crash');
      if (stop === 'page loss') f.page.emit('close', f.page);
      if (stop === 'context loss') f.backend.generation.context.emit('close');
      if (stop === 'browser loss') f.backend.generation.browser.emit('disconnected');
      release.resolve();
      result = await pending;
    };
    const code = { pause: 'PAUSED', deadline: 'TIMEOUT', close: 'CANCELLED', cancel: 'CANCELLED' }[stop] ?? 'BROWSER_CRASH';
    await assert.rejects(f.fetch(), { code });
    await f.backend.close();
    assert.equal(connections(), 0);
    assert.equal(result, 'closed');
    assert.deepEqual(f.page.eventNames(), []);
    assert.deepEqual(f.backend.generation.browser.eventNames(), []);
    assert.deepEqual(f.backend.generation.context.eventNames(), []);
  });
}

// A browser interruption usually rejects the in-flight read instead of
// resolving it. The rejection must not replace the reason that stopped it.
function rejectRead(f, stage, interrupt, cause = new Error('private browser detail')) {
  f.hooks[stage] = async () => {
    interrupt();
    await Promise.resolve();
    throw cause;
  };
}

for (const [reason, code] of [
  ['pause', 'PAUSED'], ['cancel', 'CANCELLED'], ['close', 'CANCELLED'],
  ['crash', 'BROWSER_CRASH'], ['deadline', 'TIMEOUT'], ['runtime', 'BUDGET_EXCEEDED'],
  ['disconnect', 'BROWSER_CRASH'], ['page closed', 'BROWSER_CRASH'],
  ['401', 'AUTH_REQUIRED'], ['429', 'RATE_LIMITED'], ['transfer', 'CONTENT_TOO_LARGE'],
]) {
  test('RF2b rejected frame read preserves ' + reason, async t => {
    if (reason === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t);
    rejectRead(f, 'frame', () => {
      switch (reason) {
        case 'pause': f.control.abort(error('PAUSED')); break;
        case 'cancel': f.control.abort(); break;
        case 'close': void f.backend.close(); break;
        case 'crash': f.page.emit('crash'); break;
        case 'deadline': t.mock.timers.tick(5000); break;
        case 'runtime': f.control.abort(new CollectorError(code, 'runtime', 'Deadline.')); break;
        case 'disconnect': f.backend.generation.browser.isConnected = () => false; break;
        case 'page closed': f.page.isClosed = () => true; break;
        case 'transfer': f.proxy.last_error = error(code); break;
        default: f.response(Number(reason));
      }
    });
    await assert.rejects(f.fetch(), { code });
    assert.deepEqual(f.delays, reason === '429' ? [15000] : []);
    assert.deepEqual(f.steps.slice(-2), ['frame', 'close']);
    assert.deepEqual(f.page.eventNames(), []);
    assert.equal(f.backend.session.state.browser_state, undefined);
  });
}

for (const stage of ['goto', 'initial marker', 'initial DOM', 'click']) {
  for (const [status, code] of [[403, 'POLICY_DENIED'], [503, 'HTTP_ERROR']]) {
    test('RF2b rejected ' + stage + ' keeps main response ' + status, async t => {
      const f = fixture(t, { actions: [{ type: 'click', selector: 'button' }] });
      rejectRead(f, stage, () => f.response(status));
      await assert.rejects(f.fetch(), { code, stage: 'http', retryable: status === 503 });
      assert.equal(f.backend.last_page.status, status);
      assert.deepEqual(f.steps.slice(-2), [stage, 'close']);
      assert.deepEqual(f.page.eventNames(), []);
    });
  }
}

for (const stage of ['goto', 'selector']) for (const loss of ['page', 'browser']) {
  for (const [status, code] of [[403, 'POLICY_DENIED'], [503, 'HTTP_ERROR']]) {
    test('RF2b ' + loss + ' loss before rejected ' + stage + ' keeps HTTP ' + status, async t => {
      const f = fixture(t, { wait: stage === 'selector' });
      rejectRead(f, stage, () => {
        f.response(status);
        if (loss === 'page') f.page.isClosed = () => true;
        else f.backend.generation.browser.isConnected = () => false;
      });
      await assert.rejects(f.fetch(), { code, stage: 'http', retryable: status === 503 });
      assert.equal(f.backend.generation.usable, false);
      assert.deepEqual(f.steps.slice(-2), [stage, 'close']);
      assert.deepEqual(f.page.eventNames(), []);
    });
  }
}

for (const [message, code] of [['operation timeout', 'TIMEOUT'], ['certificate failure', 'TLS_ERROR']]) {
  test('RF2b context loss before a specific navigation diagnostic keeps ' + code, async t => {
    const f = fixture(t);
    let reads = 0;
    rejectRead(f, 'goto', () => f.backend.generation.context.emit('close'), {
      toString() { assert.equal(++reads, 1); return message; },
    });
    await assert.rejects(f.fetch(), { code });
    assert.equal(reads, 1);
    assert.equal(f.backend.generation.usable, false);
  });
}

for (const code of ['STORAGE_ERROR', 'CANCELLED', 'TIMEOUT', 'CONTENT_TOO_LARGE', 'NETWORK_ERROR']) {
  test('RF2b observed main response keeps classified ' + code, async t => {
    const f = fixture(t);
    rejectRead(f, 'goto', () => {
      f.response(503);
      if (code === 'CANCELLED') f.control.abort();
      if (code === 'CONTENT_TOO_LARGE') f.proxy.last_error = error(code);
    }, ['CANCELLED', 'CONTENT_TOO_LARGE'].includes(code) ? undefined : error(code));
    await assert.rejects(f.fetch(), { code });
  });
}

test('RF2b rejected initial DOM read uses the latest response after a new navigation', async t => {
  const f = fixture(t);
  rejectRead(f, 'initial DOM', () => { f.response(503); f.response(200); });
  await assert.rejects(f.fetch(), { code: 'NETWORK_ERROR' });
  assert.equal(f.backend.last_page.status, 200);
});

for (const stage of ['final marker', 'final DOM', 'screenshot', 'frame', 'cookies']) {
  for (const [status, code] of [[403, 'POLICY_DENIED'], [503, 'HTTP_ERROR'], [200, 'CONTENT_INVALID']]) {
    test('RF2b rejected ' + stage + ' read during main document change ' + status, async t => {
      const f = fixture(t, { screenshot: stage === 'screenshot' });
      f.hooks.goto = () => f.response(200);
      rejectRead(f, stage, () => {
        if (status === 200) f.page.emit('framenavigated', f.main);
        else f.response(status);
      });
      await assert.rejects(f.fetch(), { code, retryable: status === 503 });
      assert.equal(f.backend.last_page.status, status);
      assert.deepEqual(f.steps.slice(-2), [stage, 'close']);
      assert.deepEqual(f.page.eventNames(), []);
      assert.equal(f.backend.session.state.browser_state, undefined);
    });
  }
}

for (const stage of ['frame', 'cookies', 'save']) {
  test('RF2b classified storage failure wins over navigation and pause at ' + stage, async t => {
    const f = fixture(t);
    const failure = new CollectorError('STORAGE_ERROR', stage, 'Write failed.');
    rejectRead(f, stage, () => { f.response(503); f.control.abort(error('PAUSED')); }, failure);
    await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR', stage });
    assert.deepEqual(f.steps.slice(-2), [stage, 'close']);
  });
}

test('RF2b attached frame read failure without interruption remains a storage error', async t => {
  const f = fixture(t);
  rejectRead(f, 'frame', () => f.response(503, {}));
  await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR', stage: 'session',
    message: 'Cannot read the owned browser frame storage.' });
  assert.deepEqual(f.steps.slice(-2), ['frame', 'close']);
});

const origin = new URL(url).origin;
const item = { name: 'key', value: 'saved' };
const cookie = { name: 'fixture', value: 'saved', domain: host, path: '/' };
const frameWith = state => ({ url: () => url, evaluate: async () => state });

const partitioned = { ...cookie, secure: true, partitionKey: 'https://example.test' };
for (const [engine, reason, cookies] of [
  ['chromium', 'same identity', [cookie, { ...cookie, value: 'changed', httpOnly: true }]],
  ['camoufox', 'same identity', [cookie, { ...cookie }]],
  ['chromium', 'default ancestor flag collision', [partitioned, { ...partitioned, _crHasCrossSiteAncestor: true }]],
  ['chromium', 'empty partition', [{ ...cookie, partitionKey: '' }]],
  ['chromium', 'noncanonical partition', [{ ...cookie, partitionKey: url }]],
  ['chromium', 'orphaned ancestor flag', [{ ...cookie, _crHasCrossSiteAncestor: false }]],
  ['chromium', 'domain alias', [cookie, { ...cookie, domain: '.127.0.0.1' }]],
  ['chromium', 'path alias', [cookie, { ...cookie, path: '/private/../' }]],
  ['chromium', 'partition alias', [partitioned, { ...partitioned, partitionKey: 'https://sub.example.test' }]],
  ['camoufox', 'unsupported partition', [partitioned]],
  ['camoufox', 'unsupported ancestor flag', [{ ...cookie, _crHasCrossSiteAncestor: true }]],
]) test('RF2b cookie capture rejects ' + engine + ' ' + reason, async t => {
  const f = fixture(t, { engine });
  const previous = { cookies: [cookie], origins: [] };
  f.backend.session.state.browser_state = previous;
  f.backend.generation.context.cookies = async () => cookies;
  await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR', stage: 'session' });
  assert.ok(f.backend.session.state.browser_state === previous);
  assert.ok(!f.steps.includes('save'));
});

test('RF2b cookie capture preserves distinct names, domains, paths and Chromium partitions', async t => {
  const f = fixture(t);
  const cookies = [cookie, { ...cookie, name: 'Fixture' }, { ...cookie, domain: 'fixture.invalid' },
    { ...cookie, domain: '.fixture.invalid' }, { ...cookie, path: '/a%20b' }, { ...cookie, path: '//a/b' },
    { ...partitioned, partitionKey: 'https://example.co.uk' }, { ...partitioned, partitionKey: 'https://a.github.io' },
    { ...partitioned, partitionKey: 'https://[::1]' }, { ...partitioned, partitionKey: 'https://example.test.' },
    { ...cookie, path: '/other' }, partitioned, { ...partitioned, _crHasCrossSiteAncestor: false },
    { ...partitioned, partitionKey: 'https://other.test', _crHasCrossSiteAncestor: true }];
  f.backend.generation.context.cookies = async () => cookies;
  await f.fetch();
  assert.deepEqual(f.backend.session.state.browser_state.cookies, cookies);
  assert.equal(f.steps.filter(name => name === 'save').length, 1);
});

for (const [reason, state, cookies = [cookie]] of [
  ['missing key', { origin, localStorage: [{ ...item, name: null }] }],
  ['missing value', { origin, localStorage: [{ ...item, value: null }] }],
  ['duplicate keys', { origin, localStorage: [item, item] }],
  ['noncanonical origin', { origin: url, localStorage: [] }],
  ['missing origin', { localStorage: [] }],
  ['missing reply', undefined],
  ['invalid cookie', null, [{ ...cookie, value: null }]],
  ['missing cookies', null, null],
]) test('RF2b session capture rejects ' + reason + ' before saving', async t => {
  const f = fixture(t);
  const previous = { cookies: [cookie], origins: [{ origin, localStorage: [item] }] };
  f.backend.session.state.browser_state = previous;
  f.page.frames = () => [frameWith(state)];
  f.backend.generation.context.cookies = async () => cookies;
  await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR', stage: 'session' });
  assert.ok(f.backend.session.state.browser_state === previous);
  assert.ok(!f.steps.includes('save'));
});

test('RF2b session capture preserves policy and interruption before inspecting storage', async t => {
  const f = fixture(t);
  f.page.frames = () => [frameWith({ origin: 'https://outside.invalid', localStorage: [] })];
  await assert.rejects(f.fetch(), { code: 'POLICY_DENIED', stage: 'scope' });
  f.page.frames = () => [{ url: () => url, evaluate: async () => {
    f.control.abort(error('PAUSED'));
    return { origin: 'https://outside.invalid', localStorage: [] };
  } }];
  await assert.rejects(f.fetch(), { code: 'PAUSED' });
  assert.ok(!f.steps.includes('save'));
});

test('RF2b session capture merges same-origin frames and retains untouched storage', async t => {
  const f = fixture(t);
  const prior = { origin: 'https://fixture.invalid', localStorage: [item] };
  const latest = { origin, localStorage: [{ name: '', value: '' }] };
  const cookies = [{ ...cookie, secure: true, partitionKey: origin, _crHasCrossSiteAncestor: false }];
  f.backend.session.state.browser_state = { cookies: [], origins: [prior] };
  f.page.frames = () => [frameWith({ origin, localStorage: [item] }), frameWith(latest), frameWith(null)];
  f.backend.generation.context.cookies = async () => cookies;
  await f.fetch();
  assert.deepEqual(f.backend.session.state.browser_state, { cookies, origins: [latest, prior] });
  assert.equal(f.steps.filter(name => name === 'save').length, 1);
});

for (const invalidate of [false, true]) {
  test('RF2b session capture rolls back a failed first write, invalidated=' + invalidate, async t => {
    const f = fixture(t), session = f.backend.session;
    session.state = { config: { marker: 'previous' } };
    const expected = invalidate ? {} : structuredClone(session.state);
    f.hooks.save = () => {
      if (invalidate) session.state = {};
      throw error('STORAGE_ERROR');
    };
    await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR', stage: 'fixture' });
    assert.deepEqual(session.state, expected);
  });
}

test('RF2b session capture keeps the last good snapshot when a write exceeds 8 MiB', async t => {
  const root = await mkdtemp(join(tmpdir(), 'capture-size-'));
  const config = validateConfig(source({ mode: 'browser', session_ref: 'size' }));
  const file = join(root, 'sessions', config.source_id, 'chromium', config.session_ref, 'state.json');
  const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' }, {}, root);
  const { session } = backend;
  t.after(async () => { await backend.close(); await rm(root, { recursive: true, force: true }); });
  await session.open(root, config, 'chromium', 'fixture');
  backend.generation.context = { cookies: async () => [cookie] };
  const capture = value => backend.saveSession({
    frames: () => [frameWith({ origin, localStorage: [{ name: 'key', value }] })],
  }, () => {});
  await capture('saved');
  const previous = session.state.browser_state, bytes = await readFile(file);
  await assert.rejects(capture('x'.repeat(8 * 1024 * 1024)), { code: 'STORAGE_ERROR', stage: 'session' });
  assert.ok(session.state.browser_state === previous);
  assert.ok(bytes.equals(await readFile(file)));
  await capture('retry');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).state.browser_state.origins[0].localStorage[0].value, 'retry');
});

for (const main of [true, false]) {
  test('RF2b rejected read on detached ' + (main ? 'main frame' : 'child frame'), async t => {
    const f = fixture(t);
    const frame = f.page.frames()[0];
    frame.isDetached = () => true;
    f.page.frames = () => [frame];
    if (main) f.page.mainFrame = () => frame;
    rejectRead(f, 'frame', () => {});
    if (main) {
      await assert.rejects(f.fetch(), { code: 'CONTENT_INVALID' });
      assert.deepEqual(f.steps.slice(-2), ['frame', 'close']);
    } else {
      assert.equal((await f.fetch()).status, 200);
      assert.deepEqual(f.steps.slice(-3), ['cookies', 'save', 'close']);
    }
  });
}

test('RF2b rejected DOM read with only a subframe change keeps the original failure', async t => {
  const f = fixture(t);
  rejectRead(f, 'final DOM', () => f.response(403, {}), new Error('Timeout while reading'));
  await assert.rejects(f.fetch(), { code: 'TIMEOUT', stage: 'browser' });
});

for (const stage of ['final marker', 'final DOM', 'frame', 'cookies', 'save']) {
  test('RF2b current page byte limit still applies during ' + stage, options, async t => {
    const f = fixture(t);
    const { send, connections } = await loopback(t, f.proxy);
    f.hooks[stage] = () => send('GET', host);
    await assert.rejects(f.fetch(), { code: 'CONTENT_TOO_LARGE', stage: 'transport' });
    assert.equal(connections(), 1);
    if (stage !== 'save') assert.ok(!f.steps.includes('save'));
    assert.deepEqual(f.page.eventNames(), []);
    delete f.hooks[stage];
    assert.equal((await f.fetch()).status, 200);
    assert.equal(f.proxy.last_error, null);
  });
}

for (const stage of ['final marker', 'final DOM', 'screenshot', 'cookies', 'save']) {
  for (const change of ['response', 'commit', 'url']) {
    test('RF2b does not combine documents after ' + change + ' at ' + stage, async t => {
      const f = fixture(t, { screenshot: true });
      f.hooks.goto = () => f.response(200);
      f.hooks[stage] = () => {
        if (change === 'response') f.response(200);
        if (change === 'commit') f.page.emit('framenavigated', f.main);
        if (change === 'url') f.move(url + '?new');
      };
      await assert.rejects(f.fetch(), { code: 'CONTENT_INVALID' });
      if (stage !== 'save') assert.ok(!f.steps.includes('save'));
      if (['final marker', 'final DOM'].includes(stage)) assert.ok(!f.steps.includes('screenshot'));
      assert.equal(f.backend.last_page.status, 200);
      assert.deepEqual(f.page.eventNames(), []);
    });
  }
}

for (const [status, code] of [[403, 'POLICY_DENIED'], [503, 'HTTP_ERROR']]) {
  test('RF2b a replacement document keeps HTTP ' + status + ' during capture', async t => {
    const f = fixture(t);
    f.hooks.goto = () => f.response(200);
    f.hooks['final DOM'] = () => f.response(status);
    await assert.rejects(f.fetch(), { code, retryable: status === 503 });
    assert.equal(f.backend.last_page.status, status);
    assert.ok(!f.steps.includes('save'));
  });
}

test('RF2b completed actions and later subframe events keep the final document valid', async t => {
  const f = fixture(t, { screenshot: true, actions: [{ type: 'click', selector: 'button' }] });
  f.hooks.click = () => {
    f.move(url + '?next');
    f.response(201);
    f.page.emit('framenavigated', f.main);
  };
  f.hooks.screenshot = () => {
    const subframe = {};
    f.response(503, subframe);
    f.page.emit('framenavigated', subframe);
  };
  const result = await f.fetch();
  assert.equal(result.status, 201);
  assert.equal(result.url, url + '?next');
  assert.equal(result.text, '<h1>Fixture</h1>');
  assert.equal(result.screenshot.toString(), 'fixture');
  assert.deepEqual(f.page.eventNames(), []);
});

test('RF2b partial navigation listener registration leaves unrelated listeners intact', async t => {
  const f = fixture(t);
  const other = () => {};
  f.page.on('framenavigated', other);
  const on = f.page.on;
  f.page.on = function (name, callback) {
    on.call(this, name, callback);
    if (name === 'framenavigated') throw new Error('registration failed');
    return this;
  };
  await assert.rejects(f.fetch(), { code: 'NETWORK_ERROR' });
  assert.deepEqual(f.page.listeners('framenavigated'), [other]);
  assert.deepEqual(f.steps, ['close']);
});

test('RF2b released navigation callback cannot inspect a closed page', async t => {
  const f = fixture(t);
  let late;
  f.hooks.goto = () => { late = f.page.listeners('framenavigated')[0]; };
  await f.fetch();
  f.page.mainFrame = t.mock.fn(() => { throw new Error('closed'); });
  late(f.main);
  assert.equal(f.page.mainFrame.mock.callCount(), 0);
});

for (const code of ['NETWORK_ERROR', 'STORAGE_ERROR']) {
  test('RF2b main frame read failure stays inside navigation callback, ' + code, async t => {
    const f = fixture(t);
    let escaped;
    f.hooks['final DOM'] = () => {
      f.page.mainFrame = () => { throw code === 'NETWORK_ERROR' ? new Error('private detail') : error(code); };
      try { f.page.emit('framenavigated', f.main); }
      catch (cause) { escaped = cause; }
    };
    await assert.rejects(f.fetch(), cause => {
      assert.equal(cause.code, code);
      assert.doesNotMatch(cause.message, /private detail/);
      return true;
    });
    assert.equal(escaped, undefined);
    assert.deepEqual(f.page.eventNames(), []);
  });
}

test('RF2b early transfer release is shared and reports failure even on abort', async t => {
  const f = fixture(t);
  const end = f.proxy.endByteBudget.bind(f.proxy);
  let closes = 0, early = false;
  f.proxy.endByteBudget = () => { closes++; end(); throw error('STORAGE_ERROR'); };
  f.hooks.goto = () => { f.control.abort(); early = closes === 1; };
  await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR' });
  assert.ok(early);
  assert.equal(closes, 1);
  assert.deepEqual(f.page.eventNames(), []);
});

for (const code of ['STORAGE_ERROR', 'CANCELLED', 'AUTH_REQUIRED', 'RATE_LIMITED']) {
  test('RF2b document change preserves ' + code, async t => {
    const f = fixture(t);
    f.hooks.cookies = () => {
      f.page.emit('framenavigated', f.main);
      if (code === 'STORAGE_ERROR') throw error(code);
      if (code === 'CANCELLED') f.control.abort();
      if (code === 'AUTH_REQUIRED') f.response(401);
      if (code === 'RATE_LIMITED') f.response(429);
    };
    await assert.rejects(f.fetch(), { code });
    assert.deepEqual(f.delays, code === 'RATE_LIMITED' ? [15000] : []);
    assert.deepEqual(f.page.eventNames(), []);
  });
}
