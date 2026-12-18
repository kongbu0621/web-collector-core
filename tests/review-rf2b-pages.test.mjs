import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { BrowserBackend } from '../dist/backends/browser.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, prepare) {
  const files = { backend: 'chromium', version: 'fixture', executable: '/fixture' };
  const backend = new BrowserBackend(validateConfig(source({ mode: 'browser', respect_robots_txt: false })),
    files, { ensureRobots: async () => {} }, '');
  const { gate, proxy } = backend.generation;
  const noop = async () => {};
  Object.assign(gate, { prepare: noop, attach: noop, bind: noop, unbind: noop, idle: noop, close: noop });
  Object.assign(proxy, { url: 'http://127.0.0.1:1', start: noop, close: noop });
  const open = new Set();
  const context = Object.assign(new EventEmitter(), {
    pages: () => [...open], isClosed: () => context.closed,
    close: async () => { context.closed = true; context.emit('close'); },
    routeWebSocket: noop, unrouteAll: noop, cookies: async () => [],
  });
  let connected = true;
  const browser = {
    version: () => files.version, isConnected: () => connected,
    newContext: async () => context, close: async () => { connected = false; },
  };
  t.mock.method(chromium, 'launch', async () => browser);
  t.after(() => backend.close().catch(() => {}));
  const emit = page => {
    open.add(page);
    context.emit('page', page);
    return page;
  };
  function page(onClose = noop) {
    const p = Object.assign(new EventEmitter(), {
      closes: 0, visits: 0, isClosed: () => !open.has(p),
      close: async () => { p.closes++; await onClose(); open.delete(p); },
      goto: async () => {
        if (p.closes) throw new Error('Page is closing');
        p.visits++;
      },
      url: () => url, frames: () => [], content: async () => '<h1>main</h1>',
    });
    return p;
  }
  const fetch = (signal = t.signal) => backend.fetch(url, signal);
  const signal = prepare?.({ context, open, emit, page }) ?? t.signal;
  await backend.start(signal);
  return { backend, context, open, emit, page, fetch };
}

for (const timing of ['before', 'first event', 'second event', 'during navigation', 'after close']) {
  test('RF2b extra page ' + timing + ' never displaces the requested page', async t => {
    const { backend, context, open, emit, page, fetch } = await fixture(t);
    const first = page(), extra = page(), next = page();
    if (timing === 'before') emit(extra);
    context.newPage = async () => {
      if (timing === 'first event') emit(extra);
      emit(first);
      if (timing === 'second event') emit(extra);
      return first;
    };
    if (timing === 'during navigation') {
      const goto = first.goto;
      first.goto = async () => { await goto(); emit(extra); };
    }
    assert.equal((await fetch()).status, 200);
    if (timing === 'after close') emit(extra);
    context.newPage = async () => emit(next);
    assert.equal((await fetch()).status, 200);
    await backend.close();
    assert.deepEqual([first.visits, extra.visits, next.visits], [1, 0, 1]);
    assert.deepEqual([first.closes, extra.closes, next.closes], [1, 1, 1]);
    assert.equal(open.size, 0);
    assert.deepEqual(context.eventNames(), []);
  });
}

test('RF2b claims extra pages already present when the context arrives', async t => {
  let early;
  const { backend, open } = await fixture(t, ({ emit, page }) => { early = emit(page()); });
  await backend.close();
  assert.equal(early.closes, 1);
  assert.equal(open.size, 0);
});

test('RF2b repeated and delayed page events never reassign an owner', async t => {
  const { backend, context, emit, page, fetch } = await fixture(t);
  const main = page(), extra = page();
  context.newPage = async () => {
    emit(main);
    emit(extra);
    emit(extra);
    return main;
  };
  const goto = main.goto;
  main.goto = async () => {
    context.emit('page', extra);
    context.emit('page', main);
    await goto();
  };
  await fetch();
  await backend.close();
  assert.deepEqual([main.closes, extra.closes], [1, 1]);
});

test('RF2b a late main page event during another operation does not close it twice', async t => {
  const { backend, context, emit, page, fetch, open } = await fixture(t);
  const main = page(), next = page();
  context.newPage = async () => { open.add(main); return main; };
  await fetch();
  context.newPage = async () => {
    emit(next);
    context.emit('page', main);
    return next;
  };
  await fetch();
  await backend.close();
  assert.deepEqual([main.visits, main.closes, next.visits, next.closes], [1, 1, 1, 1]);
});

for (const fault of ['throw', 'reject']) test('RF2b rolls back every observed page on newPage ' + fault, async t => {
  const { backend, context, open, emit, page, fetch } = await fixture(t);
  const extras = [page(), page(), page()];
  context.newPage = () => {
    for (const extra of extras) emit(extra);
    const error = new CollectorError('STORAGE_ERROR', 'create_page', 'fixture');
    if (fault === 'throw') throw error;
    return Promise.reject(error);
  };
  await assert.rejects(fetch(), { code: 'STORAGE_ERROR', stage: 'create_page' });
  const next = page();
  context.newPage = async () => emit(next);
  assert.equal((await fetch()).status, 200);
  assert.deepEqual(extras.map(p => p.closes), [1, 1, 1]);
  assert.equal(open.size, 0);
  await backend.close();
});

test('RF2b extra page close can announce another page synchronously', async t => {
  const { backend, context, emit, page, fetch, open } = await fixture(t);
  const nested = page(), main = page(), extra = page(() => { emit(nested); });
  context.newPage = async () => { emit(extra); return emit(main); };
  await fetch();
  await backend.close();
  assert.deepEqual([main.closes, extra.closes, nested.closes], [1, 1, 1]);
  assert.equal(open.size, 0);
});

for (const outcome of ['success', 'storage', 'throw']) {
  test('RF2b generation waits for a lone popup close with ' + outcome, { timeout: 5000 }, async t => {
    const { backend, emit, page, context } = await fixture(t);
    const release = Promise.withResolvers();
    const extra = emit(page(async () => {
      await release.promise;
      if (outcome === 'storage') throw new CollectorError('STORAGE_ERROR', 'extra_page', 'fixture');
    }));
    if (outcome === 'throw') {
      const other = page();
      other.close = () => { throw new Error('fixture'); };
      emit(other);
    }
    const pending = backend.close();
    const result = pending.catch(error => error);
    let ended = false;
    void result.then(() => { ended = true; });
    await tick();
    const early = ended;
    release.resolve();
    const failure = await result;
    assert.equal(early, false);
    assert.equal(extra.closes, 1);
    assert.equal(failure?.code, { storage: 'STORAGE_ERROR', throw: 'INTERNAL_ERROR' }[outcome]);
    assert.equal(backend.close(), pending);
    assert.deepEqual(context.eventNames(), []);
  });
}

for (const end of ['close', 'pause', 'cancel']) for (const late of ['resolve', 'reject']) {
  test('RF2b page acquisition with popup during ' + end + ' then ' + late, { timeout: 5000 }, async t => {
    const { backend, context, emit, page, fetch } = await fixture(t);
    const controller = new AbortController();
    const entered = Promise.withResolvers(), pending = Promise.withResolvers();
    const extra = page(), main = page();
    context.newPage = async () => {
      emit(extra); emit(main);
      entered.resolve();
      return pending.promise;
    };
    const result = fetch(controller.signal).catch(error => error);
    await entered.promise;
    let finished = false;
    const closing = end === 'close' ? backend.close().then(() => { finished = true; }) : undefined;
    if (!closing) controller.abort(new CollectorError(end === 'pause' ? 'PAUSED' : 'CANCELLED', 'runtime', 'stop'));
    await tick();
    assert.equal(finished, false);
    if (late === 'resolve') pending.resolve(main);
    else pending.reject(new Error('Page creation interrupted'));
    assert.equal((await result).code, end === 'pause' ? 'PAUSED' : 'CANCELLED');
    await (closing ?? backend.close());
    assert.deepEqual([extra.closes, main.closes], [1, 1]);
    assert.deepEqual([extra.visits, main.visits], [0, 0]);
    assert.deepEqual(context.eventNames(), []);
  });
}
for (const event of ['page', 'close']) {
  test('RF2b cancellation while registering ' + event + ' skips remaining context work', async t => {
    const controller = new AbortController();
    let routes = 0, current;
    const registering = name => { if (name === event) controller.abort(); };
    await assert.rejects(fixture(t, ({ context }) => {
      current = context;
      context.on('newListener', registering);
      context.routeWebSocket = async () => { routes++; };
      return controller.signal;
    }), { code: 'CANCELLED' });
    current.off('newListener', registering);
    assert.deepEqual(current.eventNames(), []);
    assert.equal(current.closed, true);
    assert.equal(routes, 0);
  });
}

test('RF2b extra page can remain closing while the next requested page opens', async t => {
  const { backend, context, emit, page, fetch, open } = await fixture(t);
  const release = Promise.withResolvers();
  const extra = page(() => release.promise);
  const main = page(), next = page();
  context.newPage = async () => { emit(main); emit(extra); return main; };
  try {
    await fetch();
    assert.equal(extra.closes, 1);
    assert.ok(open.has(extra));
    context.newPage = async () => emit(next);
    assert.equal((await fetch()).status, 200);
    assert.deepEqual([main.visits, next.visits], [1, 1]);
  } finally {
    release.resolve();
    await backend.close();
  }
  assert.equal(open.size, 0);
});
