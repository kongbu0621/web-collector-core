import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { BrowserBackend } from '../dist/backends/browser.js';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { sourceSchema } from '../dist/contracts/schemas.js';
import { validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const tick = () => new Promise(resolve => setImmediate(resolve));
const storage = stage => new CollectorError('STORAGE_ERROR', stage, 'fixture');
const mainFrame = {};
function response(status, overrides = {}) {
  return {
    status: () => status, url: () => url, frame: () => mainFrame,
    request: () => ({ isNavigationRequest: () => true }),
    headers: () => ({ 'retry-after': '17', 'content-type': 'text/html' }),
    ...overrides,
  };
}

function fixture(t, limited) {
  const pages = [], contexts = [], cooldowns = [], browsers = [];
  const noop = async () => {};
  for (const name of ['prepare', 'attach', 'bind', 'unbind', 'idle', 'close']) {
    t.mock.method(BrowserRequestGate.prototype, name, noop);
  }
  t.mock.method(GuardProxy.prototype, 'start', async function () { this.url = 'http://127.0.0.1:1'; });
  t.mock.method(GuardProxy.prototype, 'close', noop);
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      closes: 0, version: () => 'fixture', isConnected: () => !browser.closes,
      close: async () => { browser.closes++; },
      newContext: async () => {
        const context = Object.assign(new EventEmitter(), {
          closes: 0, isClosed: () => !!context.closes, pages: () => [],
          routeWebSocket: noop, unrouteAll: noop, cookies: async () => [],
          close: async () => { context.closes++; context.emit('close'); },
          newPage: async () => {
            const p = pages.shift();
            assert.ok(p);
            context.emit('page', p);
            return p;
          },
        });
        contexts.push(context);
        return context;
      },
    };
    browsers.push(browser);
    return browser;
  });
  const backend = new BrowserBackend(validateConfig(source({
    mode: 'browser', respect_robots_txt: false, session_ref: 'fixture',
    // The original RF2b schema predates this option.
    ...('session_clear_on_auth_failure' in sourceSchema.shape ? { session_clear_on_auth_failure: true } : {}),
  })), { backend: 'chromium', version: 'fixture' }, { ensureRobots: noop }, '', () => {},
  delay => { cooldowns.push(delay); limited?.(); });
  const invalidate = t.mock.fn(noop);
  Object.assign(backend.session, { open: noop, close: noop, save: noop, invalidate });
  t.after(() => backend.close().catch(() => {}));
  const page = () => {
    const p = Object.assign(new EventEmitter(), {
      goto: noop, close: noop, mainFrame: () => mainFrame, frames: () => [],
      url: () => url, content: async () => '<h1>Fixture</h1>',
    });
    pages.push(p);
    return p;
  };
  const fetch = (signal = t.signal) => backend.fetch(url, signal);
  return { backend, contexts, browsers, page, fetch, invalidate, cooldowns };
}
for (const status of [401, 429]) for (const phase of ['goto', 'close']) {
  test('RF2b observes ' + status + ' without an attached frame at ' + phase, async t => {
    const { page, fetch, invalidate, cooldowns } = fixture(t);
    const current = page();
    let escaped;
    current[phase] = async () => {
      try {
        current.emit('response', response(status, { frame() { throw new Error('Frame not available'); } }));
      } catch (error) { escaped = error; }
    };
    const outcome = await fetch().catch(error => error);
    assert.equal(escaped, undefined);
    assert.equal(outcome.code, status === 401 ? 'AUTH_REQUIRED' : 'RATE_LIMITED');
    assert.deepEqual(cooldowns, status === 429 ? [17000] : []);
    assert.equal(invalidate.mock.callCount(), Number(status === 401));
  });
}

for (const event of ['response', 'dialog', 'download']) {
  test('RF2b stale ' + event + ' callback cannot affect the next page', async t => {
    const { backend, page, fetch, cooldowns } = fixture(t);
    const first = page(), next = page();
    let late, tasks = 0;
    first.goto = async () => { late = first.listeners(event)[0]; };
    await fetch();
    next.goto = async () => {
      next.emit('response', response(200));
      const operation = async () => { tasks++; };
      late(event === 'response' ? response(429) : { dismiss: operation, cancel: operation });
    };
    assert.equal((await fetch()).status, 200);
    assert.deepEqual(backend.last_page, { status: 200, url });
    assert.deepEqual(cooldowns, []);
    assert.equal(tasks, 0);
  });
}

for (const cut of ['status', 'request', 'frame', 'headers']) {
  test('RF2b ordinary metadata failure is contained at ' + cut, async t => {
    const { page, fetch } = fixture(t);
    const p = page();
    let escaped;
    p.goto = async () => {
      try { p.emit('response', response(200, { [cut]() { throw new Error('fixture detail'); } })); }
      catch (error) { escaped = error; }
    };
    const result = await fetch().catch(error => error);
    assert.equal(escaped, undefined);
    assert.equal(result.code, 'NETWORK_ERROR');
    assert.doesNotMatch(result.message, /fixture detail/);
    assert.deepEqual(p.eventNames(), []);
  });
}

for (const status of [401, 429]) for (const cut of ['headers', 'request', 'frame']) {
  test('RF2b keeps ' + status + ' and storage failure at ' + cut, async t => {
    const { page, fetch, invalidate, cooldowns } = fixture(t);
    const p = page();
    p.close = async () => {
      p.emit('response', response(status, { [cut]() { throw storage(cut); } }));
    };
    await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: cut });
    assert.equal(invalidate.mock.callCount(), Number(status === 401));
    assert.deepEqual(cooldowns, status === 429 ? [cut === 'headers' ? null : 17000] : []);
  });
}

test('RF2b records a default cooldown if the 429 headers are unavailable', async t => {
  const { page, fetch, cooldowns } = fixture(t);
  const p = page();
  p.goto = async () => {
    p.emit('response', response(429, { headers() { throw new Error('No headers'); } }));
  };
  await assert.rejects(fetch(), { code: 'RATE_LIMITED', retry_after_ms: null });
  assert.deepEqual(cooldowns, [null]);
});

test('RF2b preserves a failed cooldown write when frame lookup also fails', async t => {
  const { page, fetch, cooldowns } = fixture(t, () => { throw storage('journal'); });
  const p = page();
  p.close = async () => {
    p.emit('response', response(429, { frame() { throw new Error('No frame'); } }));
  };
  await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: 'journal' });
  assert.deepEqual(cooldowns, [17000]);
});

test('RF2b snapshots status and headers once and keeps subframe metadata separate', async t => {
  const { page, fetch, cooldowns, backend } = fixture(t);
  const p = page();
  const status = t.mock.fn(() => 201);
  const headers = t.mock.fn(() => ({ 'content-type': 'Text/Plain; charset=utf-8', 'retry-after': '5' }));
  p.goto = async () => {
    p.emit('response', response(201, { status, headers }));
    p.emit('response', response(404, { frame: () => ({}) }));
  };
  const result = await fetch();
  assert.equal(result.status, 201);
  assert.equal(result.media_type, 'text/plain');
  assert.equal(result.retry_after, '5');
  assert.equal(status.mock.callCount(), 1);
  assert.equal(headers.mock.callCount(), 1);
  assert.deepEqual(cooldowns, []);
  assert.deepEqual(backend.last_page, { status: 201, url });
});

for (const cut of ['page', 'routes', 'response', 'dialog', 'download', 'crash']) {
  test('RF2b failed ' + cut + ' cleanup retires the generation before retry', async t => {
    const { backend, contexts, browsers, page, fetch, cooldowns } = fixture(t);
    const first = page(), second = page();
    const off = first.off;
    const fail = () => { throw new Error('release failed'); };
    first.off = function (name, fn) {
      if (name === cut) fail();
      return off.call(this, name, fn);
    };
    first.goto = async () => {
      if (cut === 'page') first.close = fail;
      if (cut === 'routes') contexts[0].unrouteAll = fail;
      throw new CollectorError('NETWORK_ERROR', 'navigation', 'fixture');
    };
    const initial = backend.generation;
    const error = await fetch().catch(error => error);
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.ok(error.cause);
    assert.equal(initial.usable, false);
    assert.equal(browsers[0].closes, 1);
    assert.equal(contexts[0].closes, 1);
    second.goto = async () => {
      second.emit('response', response(200));
      first.emit('response', response(429));
      first.emit('dialog', { dismiss: fail });
      first.emit('download', { cancel: fail });
      first.emit('crash');
    };
    assert.equal((await fetch()).status, 200);
    assert.notEqual(backend.generation, initial);
    assert.deepEqual(backend.last_page, { status: 200, url });
    assert.deepEqual(cooldowns, []);
    await backend.close();
    assert.deepEqual(browsers.map(b => b.closes), [1, 1]);
    assert.deepEqual(contexts.map(c => c.closes), [1, 1]);
  });
}

test('RF2b retirement waits for context release and reports the storage error', async t => {
  const { backend, contexts, browsers, page, fetch } = fixture(t);
  const p = page(), release = Promise.withResolvers();
  p.close = async () => { throw new Error('page close'); };
  p.goto = async () => {
    contexts[0].close = async () => {
      contexts[0].closes++;
      await release.promise;
      throw storage('context');
    };
  };
  let settled = false;
  const result = fetch().catch(error => { settled = true; return error; });
  await tick();
  const early = settled;
  release.resolve();
  assert.equal((await result).code, 'STORAGE_ERROR');
  assert.equal(early, false);
  const closing = backend.close();
  assert.equal(backend.close(), closing);
  await assert.rejects(closing, { code: 'STORAGE_ERROR', stage: 'context' });
  assert.equal(browsers[0].closes, 1);
  assert.equal(contexts[0].closes, 1);
});

test('RF2b ordinary navigation failure with clean releases keeps the context reusable', async t => {
  const { backend, browsers, page, fetch } = fixture(t);
  const first = page();
  page();
  first.goto = async () => { throw new Error('navigation'); };
  await assert.rejects(fetch(), { code: 'NETWORK_ERROR' });
  assert.equal(backend.generation.usable, true);
  assert.equal((await fetch()).status, 200);
  assert.equal(browsers.length, 1);
  assert.equal(browsers[0].closes, 0);
});

test('RF2b context page notifications after listener removal cannot start new work', async t => {
  const { backend, contexts, page, fetch } = fixture(t);
  page();
  await fetch();
  const onPage = contexts[0].listeners('page')[0];
  await backend.close();
  const close = t.mock.fn(async () => {});
  onPage({ close });
  assert.equal(close.mock.callCount(), 0);
});
test('RF2b revokes all page callbacks before the first listener is detached', async t => {
  const { page, fetch, cooldowns } = fixture(t);
  const p = page();
  const off = p.off;
  let invoked = 0;
  p.off = function (name, listener) {
    if (name === 'response') {
      this.emit('response', response(429));
      this.emit('crash');
      this.emit('download', { cancel: async () => { invoked++; } });
      this.emit('dialog', { dismiss: async () => { invoked++; } });
    }
    return off.call(this, name, listener);
  };
  assert.equal((await fetch()).status, 200);
  assert.deepEqual(cooldowns, []);
  assert.equal(invoked, 0);
  assert.deepEqual(p.eventNames(), []);
});

test('RF2b first page storage error outranks a second failure during retirement', async t => {
  const { backend, page, contexts, fetch } = fixture(t);
  const p = page();
  p.goto = async () => {
    contexts[0].close = async () => { throw storage('context'); };
  };
  p.close = async () => { throw storage('page'); };
  await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: 'page' });
  assert.equal(backend.generation.usable, false);
  await assert.rejects(backend.close(), { code: 'STORAGE_ERROR', stage: 'context' });
});

test('RF2b cooldown and session invalidation both survive missing frame information', async t => {
  const { page, fetch, cooldowns, invalidate } = fixture(t);
  const p = page();
  p.close = async () => {
    for (const status of [401, 429, 429]) p.emit('response', response(status, {
      frame() { throw new Error('No frame'); },
    }));
  };
  await assert.rejects(fetch(), { code: 'RATE_LIMITED', retry_after_ms: 17000 });
  assert.deepEqual(cooldowns, [17000, 17000]);
  assert.equal(invalidate.mock.callCount(), 1);
});
