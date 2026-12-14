import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { BrowserBackend } from '../dist/backends/browser.js';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { CollectorError, validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';

const files = { backend: 'chromium', build: 'chromium-headless', version: 'fixture', executable: '/fixture' };
const url = 'http://127.0.0.1/page';
const noop = async () => {};
const storage = () => new CollectorError('STORAGE_ERROR', 'fixture', 'storage failed');
const unreadable = () => { throw new Error('private diagnostic detail'); };

function setup(t, root) {
  const instances = [];
  const config = validateConfig(source({
    mode: 'browser', respect_robots_txt: false, ...(root ? { session_ref: 'fixture' } : {}),
  }));
  const counts = { proxy: 0, gate: 0, attach: 0 };
  const hooks = {};
  t.mock.method(GuardProxy.prototype, 'start', async function () { this.url = 'http://127.0.0.1:1'; });
  t.mock.method(GuardProxy.prototype, 'close', async () => { counts.proxy++; });
  t.mock.method(BrowserRequestGate.prototype, 'close', async () => { counts.gate++; });
  t.mock.method(BrowserRequestGate.prototype, 'bind', noop);
  t.mock.method(BrowserRequestGate.prototype, 'attach', async browser => {
    counts.attach++;
    await hooks.attach?.(browser);
  });
  t.mock.method(chromium, 'launch', async () => {
    const context = Object.assign(new EventEmitter(), {
      closes: 0, pages: () => [], isClosed: () => context.closes > 0,
      close: async () => { context.closes++; context.emit('close'); await hooks.contextClose?.(); },
      routeWebSocket: async () => hooks.route?.(context, browser),
      unrouteAll: noop, cookies: async () => [],
      newPage: async () => {
        const page = Object.assign(new EventEmitter(), {
          url: () => url, frames: () => [], content: async () => '<h1>Fixture</h1>',
          goto: async () => hooks.goto?.(context, browser), close: async () => hooks.pageClose?.(context, browser),
        });
        context.emit('page', page);
        return page;
      },
    });
    const browser = {
      context, closes: 0, opens: 0, version: () => files.version, isConnected: () => !browser.closes,
      close: async () => { browser.closes++; await hooks.browserClose?.(); },
      newContext: async () => { browser.opens++; return context; },
    };
    instances.push(browser);
    hooks.launch?.(browser);
    return browser;
  });
  const backend = new BrowserBackend(config, files, { ensureRobots: noop }, root ?? '');
  t.after(() => backend.close().catch(() => {}));
  return { backend, config, instances, hooks, counts, fetch: (signal = t.signal) => backend.fetch(url, signal) };
}

for (const stage of ['attach', 'route', 'goto']) {
  for (const reason of ['no prototype', 'throwing toString', 'one conversion']) {
    test('RF2b contains ' + reason + ' at ' + stage, async t => {
      const { backend, instances, hooks, fetch, counts } = setup(t);
      let conversions = 0;
      const value = reason === 'no prototype' ? Object.create(null) : {
        toString() {
          if (++conversions > 1 || reason === 'throwing toString') unreadable();
          return 'operation timeout';
        },
      };
      hooks[stage] = async () => { throw value; };
      const failure = await fetch().catch(error => error);
      assert.equal(failure.code, reason === 'one conversion' ? 'TIMEOUT' : 'NETWORK_ERROR');
      assert.doesNotMatch(failure.message, /private diagnostic detail/);
      assert.equal(conversions, Number(reason !== 'no prototype'));
      if (stage !== 'goto') {
        assert.equal(instances[0].closes, 1);
        assert.equal(instances[0].context.closes, Number(stage === 'route'));
        assert.equal(counts.proxy, 1);
        assert.equal(counts.gate, 1);
      }
      delete hooks[stage];
      assert.equal((await fetch()).status, 200);
      assert.equal(instances.length, stage === 'goto' ? 1 : 2);
      await backend.close();
      assert.ok(instances.every(b => b.closes === 1 && b.context.closes === b.opens));
    });
  }
}

for (const stage of ['attach', 'route']) {
  test('RF2b startup rollback frees the writer before a retry after ' + stage, async t => {
    const root = await mkdtemp(join(tmpdir(), 'rf2b-start-'));
    const { config, hooks, fetch } = setup(t, root);
    t.after(() => rm(root, { recursive: true, force: true }));
    hooks[stage] = async () => { throw Object.create(null); };
    const failed = await fetch().catch(error => error);
    const other = new SessionStore();
    try { await other.open(root, config, files.backend, files.version); }
    finally { await other.close(); }
    assert.equal(failed.code, 'NETWORK_ERROR');
    delete hooks[stage];
    assert.equal((await fetch()).status, 200);
  });
}

for (const stage of ['launch', 'attach']) for (const state of ['disconnected', 'throws']) {
  test('RF2b stops before the next startup step after ' + stage + ' ' + state, async t => {
    const { hooks, counts, fetch, instances } = setup(t);
    hooks[stage] = browser => { browser.isConnected = state === 'throws' ? unreadable : () => false; };
    await assert.rejects(fetch(), { code: 'BROWSER_CRASH' });
    assert.equal(counts.attach, Number(stage === 'attach'));
    assert.equal(instances[0].opens, 0);
    assert.equal(instances[0].closes, 1);
    assert.equal(counts.proxy, 1);
    delete hooks[stage];
    assert.equal((await fetch()).status, 200);
    assert.equal(instances.length, 2);
  });
}

for (const probe of ['browser', 'context']) for (const stage of ['route', 'goto']) {
  for (const [kind, code] of [['write', 'STORAGE_ERROR'], ['timeout', 'TIMEOUT'], ['ordinary', 'BROWSER_CRASH']]) {
    test('RF2b ' + stage + ' preserves ' + kind + ' when the ' + probe + ' status read fails', async t => {
      const { hooks, fetch, instances } = setup(t);
      hooks[stage] = (context, browser) => {
        if (probe === 'browser') browser.isConnected = unreadable;
        else context.isClosed = unreadable;
        if (kind === 'write') throw storage();
        throw new Error(kind);
      };
      await assert.rejects(fetch(), { code });
      if (stage === 'route') {
        assert.equal(instances[0].closes, 1);
        assert.equal(instances[0].context.closes, 1);
      }
      delete hooks[stage];
      assert.equal((await fetch()).status, 200);
      assert.equal(instances.length, 2);
      assert.equal(instances[0].closes, 1);
      assert.equal(instances[0].context.closes, 1);
    });
  }
}

test('RF2b a closed context is a browser crash even while the process is connected', async t => {
  const { hooks, fetch, instances } = setup(t);
  hooks.goto = context => {
    context.emit('close');
    throw new Error('context closed during navigation');
  };
  await assert.rejects(fetch(), { code: 'BROWSER_CRASH' });
  delete hooks.goto;
  assert.equal((await fetch()).status, 200);
  assert.equal(instances.length, 2);
});

test('RF2b a failed connection probe cannot mask page cleanup storage failure', async t => {
  const { hooks, fetch } = setup(t);
  hooks.pageClose = (_context, browser) => {
    browser.isConnected = unreadable;
    throw storage();
  };
  await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: 'fixture' });
});

test('RF2b waits for rollback and preserves a storage failure during unreadable startup error', async t => {
  const { hooks, backend, fetch, instances } = setup(t);
  const release = Promise.withResolvers();
  hooks.route = () => { throw { toString: unreadable }; };
  hooks.contextClose = async () => { await release.promise; throw storage(); };
  let settled = false;
  const pending = fetch().catch(error => { settled = true; return error; });
  await new Promise(resolve => setImmediate(resolve));
  const early = settled;
  release.resolve();
  const result = await pending;
  assert.equal(early, false);
  assert.equal(result.code, 'STORAGE_ERROR');
  assert.equal(instances[0].context.closes, 1);
  await assert.rejects(backend.close(), { code: 'STORAGE_ERROR' });
});

for (const reply of ['resolve', 'reject']) test('RF2b startup remembers a closed context on ' + reply, async t => {
  const { hooks, fetch, instances } = setup(t);
  hooks.route = context => {
    context.emit('close');
    if (reply === 'reject') throw new Error('context closed during setup');
  };
  await assert.rejects(fetch(), { code: 'BROWSER_CRASH' });
  assert.equal(instances[0].closes, 1);
  delete hooks.route;
  assert.equal((await fetch()).status, 200);
  assert.equal(instances.length, 2);
});

test('RF2b a transient status read failure rules out reusing that instance', async t => {
  const { hooks, fetch, instances } = setup(t);
  hooks.goto = (_context, browser) => {
    const original = browser.isConnected;
    browser.isConnected = () => { browser.isConnected = original; return unreadable(); };
    throw new Error('operation');
  };
  await assert.rejects(fetch(), { code: 'BROWSER_CRASH' });
  delete hooks.goto;
  assert.equal((await fetch()).status, 200);
  assert.equal(instances.length, 2);
  assert.equal(instances[0].closes, 1);
});

for (const target of ['page', 'browser']) for (const outcome of ['probe', 'both', 'late', 'disconnect', 'storage-disconnect']) {
  test('RF2b ' + target + ' protocol release with ' + outcome, async t => {
    const gate = new BrowserRequestGate('chromium', noop, () => {});
    let detached = 0;
    const connected = () => {
      if (outcome === 'probe' || outcome === 'both' || outcome === 'late' && detached) unreadable();
      return !(outcome.endsWith('disconnect') && detached);
    };
    const session = Object.assign(new EventEmitter(), {
      async send() { return { frameTree: { frame: { id: 'main' } } }; },
      async detach() {
        detached++;
        if (outcome === 'both' || outcome === 'late' || outcome === 'storage-disconnect') throw storage();
        if (outcome === 'disconnect') throw new Error('target closed');
      },
    });
    const browser = { isConnected: connected, newBrowserCDPSession: async () => session };
    const context = { browser: () => browser, newCDPSession: async () => session };
    if (target === 'page') await gate.bind({ context: () => context, isClosed: () => false }, t.signal);
    else await gate.attach(browser);
    const closing = gate.close();
    if (outcome === 'disconnect') await closing;
    else await assert.rejects(closing, { code: outcome === 'probe' ? 'INTERNAL_ERROR' : 'STORAGE_ERROR' });
    assert.equal(gate.close(), closing);
    assert.equal(detached, 1);
    assert.deepEqual(session.eventNames(), []);
  });
}
