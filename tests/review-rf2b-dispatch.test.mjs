import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { CollectorError } from '../dist/contracts/errors.js';

const paused = 'Fetch.requestPaused';
const url = 'https://fixture.invalid/';
const failure = () => new CollectorError('NETWORK_ERROR', 'fixture', 'page dispatch failed');
const event = (requestId = 'one') => ({
  requestId, frameId: 'main', resourceType: 'Document', request: { url, method: 'GET' },
});

async function local(gate, path, value = {}, beforeRead) {
  let body;
  const req = {
    url: gate.controlUrl + path, method: 'POST',
    async *[Symbol.asyncIterator]() {
      await beforeRead?.();
      yield Buffer.from(JSON.stringify(value));
    },
  };
  await gate.handle(req, { setHeader() {}, end(data) { body = JSON.parse(data); } });
  return body;
}

async function fixture(t, backend, authorize = async () => {}, send = async () => {}) {
  const failures = [], calls = [];
  const gate = new BrowserRequestGate(backend, authorize, error => failures.push(error));
  const protocol = Object.assign(new EventEmitter(), {
    async send(method, params) {
      calls.push(method);
      await send(method, params);
    },
    async detach() {},
  });
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true, newBrowserCDPSession: async () => protocol });
  t.after(() => gate.close().catch(() => {}));
  await gate.attach(browser);
  if (backend === 'camoufox') await local(gate, '/ready');
  async function bind(signal = t.signal, onSend, frameTree = { frame: { id: 'main' } }) {
    const cdp = Object.assign(new EventEmitter(), {
      async send(method) {
        if (onSend) await onSend(method);
        return { frameTree };
      },
      async detach() {},
    });
    const context = { browser: () => browser, newCDPSession: async () => cdp };
    let id;
    const page = Object.assign(new EventEmitter(), {
      isClosed: () => false, context: () => context,
      async evaluate(_fn, endpoint) {
        id = endpoint.split('/').at(-1);
        assert.deepEqual(await local(gate, '/bound', { binding_id: id, tab_id: 1 }), { allow: true });
      },
    });
    await gate.bind(page, signal);
    return {
      cdp,
      dispatch: (key, beforeRead) => {
        if (backend === 'chromium') {
          protocol.emit(paused, event(key));
          return gate.idle();
        }
        return local(gate, '/check', {
          binding_id: id, type: 'main_frame', method: 'GET', url, redirect_count: 0, body_bytes: 0,
        }, beforeRead);
      },
    };
  }
  return { gate, bind, failures, calls, protocol, browser };
}

for (const method of ['Fetch.failRequest', 'Fetch.continueRequest']) {
  test('RF2b Chromium disconnect releases a pending ' + method, { timeout: 5000 }, async t => {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    const { gate, bind, browser, failures, calls } = await fixture(t, 'chromium', undefined, async name => {
      if (name === method) { entered.resolve(); await reply.promise; }
    });
    const controller = new AbortController();
    const current = await bind(controller.signal);
    // A paused request can arrive after cancellation while Chromium is exiting.
    if (method === 'Fetch.failRequest') controller.abort();
    let drained = false;
    const work = current.dispatch().then(() => { drained = true; });
    await entered.promise;
    controller.abort();
    try {
      await tick();
      assert.equal(drained, false);
      browser.emit('disconnected');
      await tick();
      assert.equal(drained, true);
    } finally {
      reply.reject(new Error('late protocol rejection'));
      await work;
    }
    await gate.close();
    assert.deepEqual(calls, ['Fetch.enable', method]);
    assert.deepEqual(failures, []);
    assert.equal(browser.listenerCount('disconnected'), 0);
  });
}

test('RF2b Chromium disconnect during unbind releases protocol but joins authorization', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), authorized = Promise.withResolvers();
  const sending = Promise.withResolvers(), reply = Promise.withResolvers();
  const { gate, bind, browser, failures, calls } = await fixture(t, 'chromium', async () => {
    entered.resolve();
    await authorized.promise;
  }, async name => {
    if (name === 'Fetch.failRequest') { sending.resolve(); await reply.promise; }
  });
  const current = await bind();
  let drained = false, unbound = false;
  const work = current.dispatch().then(() => { drained = true; });
  await entered.promise;
  const release = gate.unbind().then(() => { unbound = true; });
  await sending.promise;
  try {
    browser.emit('disconnected');
    await tick();
    assert.equal(unbound, true);
    assert.equal(drained, false);
  } finally {
    reply.resolve();
    authorized.resolve();
    await Promise.all([release, work]);
  }
  await gate.close();
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, ['Fetch.enable', 'Fetch.failRequest']);
});

test('RF2b Chromium disconnect preserves denial and stops later protocol sends', async t => {
  const denial = failure();
  const { gate, browser, bind, calls, failures } = await fixture(t, 'chromium', async () => {
    browser.emit('disconnected');
    throw denial;
  });
  const current = await bind();
  await current.dispatch();
  await gate.close();
  assert.deepEqual(calls, ['Fetch.enable']);
  assert.deepEqual(failures, [denial]);
  assert.equal(browser.listenerCount('disconnected'), 0);
});

test('RF2b Chromium disconnect during Fetch.enable rejects setup and removes its listener', async t => {
  const gate = new BrowserRequestGate('chromium', async () => {}, () => {});
  t.after(() => gate.close());
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    newBrowserCDPSession: async () => Object.assign(new EventEmitter(), {
      async send() { browser.emit('disconnected'); },
      async detach() {},
    }),
  });
  await assert.rejects(gate.attach(browser), { code: 'BROWSER_CRASH' });
  await gate.close();
  assert.equal(browser.listenerCount('disconnected'), 0);
});

test('RF2b Chromium disconnect rejects page setup without waiting for a frame tree', { timeout: 5000 }, async t => {
  const { gate, browser, bind } = await fixture(t, 'chromium');
  const entered = Promise.withResolvers(), reply = Promise.withResolvers(), methods = [];
  const work = bind(t.signal, async name => {
    methods.push(name);
    if (name === 'Page.getFrameTree') { entered.resolve(); await reply.promise; }
  }).catch(error => error);
  await entered.promise;
  browser.emit('disconnected');
  try {
    assert.equal((await Promise.race([work, tick()]))?.code, 'BROWSER_CRASH');
  } finally {
    reply.resolve();
    await work;
  }
  await gate.close();
  assert.deepEqual(methods, ['Page.enable', 'Page.getFrameTree']);
});

test('RF2b Chromium disconnect skips queued and later authorization', async t => {
  let attempts = 0;
  const { gate, browser, bind, calls } = await fixture(t, 'chromium', async () => { attempts++; });
  const current = await bind();
  const queued = current.dispatch('queued');
  browser.emit('disconnected');
  await queued;
  await current.dispatch('later');
  await gate.close();
  assert.equal(attempts, 0);
  assert.deepEqual(calls, ['Fetch.enable']);
});

for (const level of ['browser', 'page']) {
  test('RF2b Chromium disconnect ends pending ' + level + ' CDP acquisition', { timeout: 5000 }, async t => {
    const gate = new BrowserRequestGate('chromium', async () => {}, () => {});
    t.after(() => gate.close());
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    const acquire = () => { entered.resolve(); return reply.promise; };
    const session = Object.assign(new EventEmitter(), { async send() {}, async detach() {} });
    let connected = true;
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => connected,
      newBrowserCDPSession: level === 'browser' ? acquire : async () => session,
    });
    const context = { browser: () => browser, newCDPSession: acquire };
    const page = { context: () => context, isClosed: () => false };
    if (level === 'page') await gate.attach(browser);
    const setup = (level === 'browser' ? gate.attach(browser) : gate.bind(page, t.signal)).catch(error => error);
    await entered.promise;
    connected = false;
    browser.emit('disconnected');
    try {
      assert.equal((await Promise.race([setup, tick()]))?.code, 'BROWSER_CRASH');
      await gate.close();
    } finally {
      // Playwright can also deliver a reply after the disconnect notification.
      if (level === 'page') reply.reject(new Error('late page protocol error'));
      else reply.resolve(session);
      await setup;
      await gate.close();
    }
    assert.equal(browser.listenerCount('disconnected'), 0);
    assert.equal(gate.session, undefined);
    assert.equal(gate.ownerSession, undefined);
    assert.deepEqual(session.eventNames(), []);
  });

  test('RF2b Chromium disconnect ends pending ' + level + ' CDP detach', { timeout: 5000 }, async t => {
    const { gate, browser, bind, protocol } = await fixture(t, 'chromium');
    const session = level === 'browser' ? protocol : (await bind()).cdp;
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    session.detach = () => { entered.resolve(); return reply.promise; };
    let closed = false;
    const closing = gate.close().then(() => { closed = true; });
    await entered.promise;
    try {
      await tick();
      assert.equal(closed, false);
      browser.isConnected = () => false;
      browser.emit('disconnected');
      await tick();
      assert.equal(closed, true);
    } finally {
      reply.reject(new Error('late detach rejection'));
      await closing;
    }
    assert.equal(browser.listenerCount('disconnected'), 0);
    assert.deepEqual(session.eventNames(), []);
  });
}

test('RF2b Chromium disconnect keeps a simultaneous page setup storage error', async t => {
  const { gate, browser, bind } = await fixture(t, 'chromium');
  const storage = new CollectorError('STORAGE_ERROR', 'journal', 'Write failed.');
  await assert.rejects(bind(t.signal, async () => {
    browser.emit('disconnected');
    throw storage;
  }), error => error === storage);
  await gate.close();
});

test('RF2b Chromium disconnect keeps a simultaneous detach storage error', async t => {
  const { gate, browser, protocol } = await fixture(t, 'chromium');
  protocol.detach = async () => {
    browser.isConnected = () => false;
    browser.emit('disconnected');
    throw new CollectorError('STORAGE_ERROR', 'journal', 'Write failed.');
  };
  await assert.rejects(gate.close(), { code: 'STORAGE_ERROR', stage: 'journal' });
  assert.equal(browser.listenerCount('disconnected'), 0);
});

for (const failedRemoval of [false, true]) {
  test('RF2b stopped browser ignores captured dispatch, off failure=' + failedRemoval, async t => {
    const { gate, protocol, calls } = await fixture(t, 'chromium');
    const listener = protocol.listeners(paused)[0];
    if (failedRemoval) protocol.off = () => { throw failure(); };
    const closing = gate.close();
    if (failedRemoval) await assert.rejects(closing, { code: 'NETWORK_ERROR' });
    else await closing;
    assert.equal(gate.close(), closing);
    listener(event());
    await tick();
    assert.deepEqual(calls, ['Fetch.enable']);
  });
}

for (const name of ['Page.frameAttached', 'Page.frameDetached']) {
  test('RF2b detached ' + name + ' cannot edit a subsequent frame tree', async t => {
    const { gate, bind } = await fixture(t, 'chromium');
    const { cdp } = await bind();
    const callback = cdp.listeners(name)[0];
    await gate.unbind();
    const next = await bind();
    next.cdp.emit('Page.frameAttached', { parentFrameId: 'main', frameId: 'child' });
    callback({ parentFrameId: 'main', frameId: name === 'Page.frameAttached' ? 'old' : 'child' });
    assert.deepEqual([...gate.ownedFrames.keys()], ['main', 'child']);
    next.cdp.emit('Page.frameDetached', { frameId: 'child', reason: 'swap' });
    assert.ok(gate.ownedFrames.has('child'));
    next.cdp.emit('Page.frameDetached', { frameId: 'child', reason: 'remove' });
    assert.deepEqual([...gate.ownedFrames.keys()], ['main']);
    await gate.close();
  });
}

for (const backend of ['chromium', 'camoufox']) {
  for (const stop of ['rebind', 'abort', 'close']) for (const outcome of ['resolve', 'reject']) {
    test('RF2b ' + backend + ' late dispatch ' + outcome + ' after ' + stop, { timeout: 5000 }, async t => {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const controller = new AbortController();
      let count = 0;
      const { gate, bind, calls, failures } = await fixture(t, backend, async () => {
        if (++count === 1) {
          entered.resolve();
          await release.promise;
          if (outcome === 'reject') throw failure();
        }
      });
      const first = await bind(controller.signal);
      const pending = first.dispatch();
      await entered.promise;
      let next, closed = false;
      if (stop === 'rebind') next = await bind();
      if (stop === 'abort') controller.abort();
      const closing = stop === 'close' ? gate.close().then(() => { closed = true; }) : undefined;
      await tick();
      const early = closed;
      release.resolve();
      const reply = await pending;
      await closing;
      assert.equal(early, false);
      assert.deepEqual(failures, []);
      if (backend === 'camoufox') assert.deepEqual(reply, { allow: false });
      else assert.deepEqual(calls, ['Fetch.enable', 'Fetch.failRequest']);
      if (next) {
        const result = await next.dispatch('two');
        if (backend === 'camoufox') assert.deepEqual(result, { allow: true });
        else assert.equal(calls.at(-1), 'Fetch.continueRequest');
        assert.equal(count, 2);
      }
      await gate.close();
    });
  }

  test('RF2b ' + backend + ' current dispatch still reports its error once', async t => {
    const err = failure();
    const { gate, bind, failures, calls } = await fixture(t, backend, async () => { throw err; });
    const current = await bind();
    const result = await current.dispatch();
    assert.deepEqual(failures, [err]);
    if (backend === 'camoufox') assert.deepEqual(result, { allow: false });
    else assert.deepEqual(calls, ['Fetch.enable', 'Fetch.failRequest']);
    await gate.close();
  });
}

for (const method of ['Fetch.continueRequest', 'Fetch.failRequest']) {
  test('RF2b old ' + method + ' completion cannot fail the next page', { timeout: 5000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const { bind, gate, failures } = await fixture(t, 'chromium', async () => {
      if (method === 'Fetch.failRequest') throw failure();
    }, async name => {
      if (name !== method) return;
      entered.resolve();
      await release.promise;
      throw failure();
    });
    const first = await bind();
    const work = first.dispatch();
    await entered.promise;
    await bind();
    release.resolve();
    await work;
    assert.deepEqual(failures, []);
    await gate.close();
  });
}

test('RF2b a late local read failure belongs to the original binding', async t => {
  const { gate, bind, failures } = await fixture(t, 'camoufox');
  const first = await bind();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const work = first.dispatch('one', async () => { entered.resolve(); await release.promise; throw failure(); });
  await entered.promise;
  await bind();
  release.resolve();
  assert.deepEqual(await work, { allow: false });
  assert.deepEqual(failures, []);
  await gate.close();
});

for (const outcome of ['resolve', 'reject']) {
  test('RF2b old dispatch cannot settle a reused protocol id on ' + outcome, { timeout: 5000 }, async t => {
    const waits = [Promise.withResolvers(), Promise.withResolvers()];
    const starts = [Promise.withResolvers(), Promise.withResolvers()];
    let index = 0;
    const { gate, bind, calls, failures } = await fixture(t, 'chromium', async () => {
      const n = index++;
      starts[n].resolve();
      await waits[n].promise;
      if (n === 0 && outcome === 'reject') throw failure();
    });
    const first = await bind();
    const work = first.dispatch('same');
    await starts[0].promise;
    const second = await bind();
    const current = second.dispatch('same');
    await starts[1].promise;
    waits[0].resolve();
    await tick();
    const before = [...calls];
    waits[1].resolve();
    await Promise.all([work, current]);
    assert.deepEqual(before, ['Fetch.enable', 'Fetch.failRequest']);
    assert.deepEqual(calls, [...before, 'Fetch.continueRequest']);
    assert.deepEqual(failures, []);
    await gate.close();
  });
}

for (const backend of ['chromium', 'camoufox']) {
  test('RF2b ' + backend + ' cancellation before queued dispatch skips the work', async t => {
    const controller = new AbortController();
    const authorize = t.mock.fn(async () => {});
    const { gate, bind, failures, calls } = await fixture(t, backend, authorize);
    const current = await bind(controller.signal);
    const work = current.dispatch();
    controller.abort();
    const reply = await work;
    assert.equal(authorize.mock.callCount(), 0);
    assert.deepEqual(failures, []);
    if (backend === 'camoufox') assert.deepEqual(reply, { allow: false });
    else assert.deepEqual(calls, ['Fetch.enable', 'Fetch.failRequest']);
    await gate.close();
  });
}

for (const kind of ['throw', 'reject']) {
  test('RF2b failed protocol cancellation cannot skip later ids on ' + kind, { timeout: 5000 }, async t => {
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    let count = 0;
    const { gate, bind, failures, protocol } = await fixture(t, 'chromium', async () => {
      if (++count === 2) ready.resolve();
      await release.promise;
    });
    const current = await bind();
    const cancelled = [];
    protocol.send = (method, { requestId }) => {
      assert.equal(method, 'Fetch.failRequest');
      cancelled.push(requestId);
      if (requestId === 'one') {
        if (kind === 'throw') throw failure();
        return Promise.reject(failure());
      }
      return Promise.resolve();
    };
    const work = Promise.all([current.dispatch('one'), current.dispatch('two')]);
    await ready.promise;
    try { await gate.unbind(); }
    finally { release.resolve(); await work; }
    assert.deepEqual(cancelled, ['one', 'two']);
    assert.deepEqual(failures, []);
    await gate.close();
  });

  test('RF2b failed protocol cancellation preserves the operation error on ' + kind, async t => {
    const err = failure();
    const { gate, bind, failures, protocol } = await fixture(t, 'chromium', async () => { throw err; });
    const current = await bind();
    protocol.send = () => {
      if (kind === 'throw') throw new Error('already released');
      return Promise.reject(new Error('already released'));
    };
    await current.dispatch();
    assert.deepEqual(failures, [err]);
    await gate.close();
  });
}

test('Chromium checks an isolated frame tree on each nested navigation', async t => {
  const allowed = [];
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async r => { allowed.push(r); });
  await bind();
  const page = gate.page;
  let detached = false, closed = 0, parentId = 'outer';
  const outer = { page: () => page, parentFrame: () => ({}), isDetached: () => detached };
  const foreign = { ...outer, page: () => ({}) };
  const shared = { ...outer };
  page.frames = () => [foreign, shared, outer];
  page.context().newCDPSession = async frame => {
    if (frame === shared) throw new Error('This frame does not have a separate CDP session');
    assert.equal(frame, outer);
    return {
      send: async () => ({ frameTree: { frame: { id: 'outer', parentId: 'main' },
        childFrames: [{ frame: { id: 'nested', parentId } }] } }),
      detach: async () => { closed++; },
    };
  };
  const visit = async id => {
    protocol.emit(paused, { ...event(id), frameId: 'nested' });
    await gate.idle();
  };
  await visit('owned');
  assert.equal(calls.at(-1), 'Fetch.continueRequest');
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].main_document, false);
  assert.equal(gate.ownedFrames.has('nested'), false);
  parentId = 'unrelated';
  await visit('foreign');
  assert.equal(calls.at(-1), 'Fetch.failRequest');
  parentId = 'outer';
  detached = true;
  await visit('detached');
  assert.equal(calls.at(-1), 'Fetch.failRequest');
  assert.deepEqual(failures.map(e => e.code), ['POLICY_DENIED', 'POLICY_DENIED']);
  assert.equal(allowed.length, 1);
  assert.equal(closed, 2);
  await gate.close();
});

test('Chromium releases late frame probes without authorizing a replacement page', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  const allowed = [];
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async r => { allowed.push(r); });
  await bind();
  const page = gate.page;
  page.frames = () => [{ page: () => page, parentFrame: () => ({}), isDetached: () => false }];
  let closed = 0;
  page.context().newCDPSession = async () => ({
    async send() { entered.resolve(); return reply.promise; },
    async detach() { closed++; },
  });
  protocol.emit(paused, { ...event('reused'), frameId: 'old' });
  await entered.promise;
  try { await bind(); }
  finally { reply.resolve({ frameTree: { frame: { id: 'old', parentId: 'main' } } }); }
  await gate.idle();
  assert.equal(closed, 1);
  assert.deepEqual(allowed, []);
  assert.deepEqual(failures, []);
  assert.equal(calls.at(-1), 'Fetch.failRequest');
  protocol.emit(paused, event('reused'));
  await gate.idle();
  assert.equal(calls.at(-1), 'Fetch.continueRequest');
  assert.equal(allowed.length, 1);
  await gate.close();
});

test('Chromium drops a detached subtree while keeping live siblings and swaps', async t => {
  const allowed = [];
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async r => { allowed.push(r); });
  const { cdp } = await bind();
  gate.page.frames = () => [];
  const visit = async frameId => {
    protocol.emit(paused, { ...event(frameId), frameId });
    await gate.idle();
    return calls.at(-1);
  };
  const attach = (frameId, parentFrameId) => cdp.emit('Page.frameAttached', { frameId, parentFrameId });
  attach('outer', 'main');
  attach('inner', 'outer');
  attach('sibling', 'main');
  attach('leaf', 'inner');
  cdp.emit('Page.frameDetached', { frameId: 'sibling', reason: 'swap' });
  cdp.emit('Page.frameDetached', { frameId: 'outer', reason: 'remove' });
  attach('late', 'inner');
  for (const id of ['outer', 'inner', 'leaf', 'late']) assert.equal(await visit(id), 'Fetch.failRequest', id);
  assert.equal(await visit('sibling'), 'Fetch.continueRequest');
  attach('outer', 'main');
  assert.equal(await visit('inner'), 'Fetch.failRequest');
  attach('inner', 'outer');
  assert.equal(await visit('inner'), 'Fetch.continueRequest');
  assert.equal(allowed.length, 2);
  assert.deepEqual(failures.map(e => e.code), Array(5).fill('POLICY_DENIED'));
  await gate.close();
});

test('Chromium checks the ancestry of an isolated root through probe cleanup', async t => {
  const allowed = [];
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async r => { allowed.push(r); });
  const { cdp } = await bind();
  const page = gate.page;
  const outer = { page: () => page, parentFrame: () => ({}), isDetached: () => false };
  page.frames = () => [outer];
  let parentId = 'unrelated', closed = 0;
  page.context().newCDPSession = async () => ({
    send: async () => ({ frameTree: { frame: { id: 'outer', parentId },
      childFrames: [{ frame: { id: 'inner', parentId: 'outer' } }] } }),
    detach: async () => {
      if (++closed === 2) cdp.emit('Page.frameDetached', { frameId: 'parent', reason: 'remove' });
      if (closed === 3) cdp.emit('Page.frameDetached', { frameId: 'outer', reason: 'remove' });
    },
  });
  const visit = async id => {
    protocol.emit(paused, { ...event(id), frameId: 'inner' });
    await gate.idle();
    return calls.at(-1);
  };
  const attach = () => cdp.emit('Page.frameAttached', { frameId: 'parent', parentFrameId: 'main' });
  attach();
  assert.equal(await visit('foreign'), 'Fetch.failRequest');
  parentId = 'parent';
  assert.equal(await visit('removed'), 'Fetch.failRequest');
  attach();
  cdp.emit('Page.frameAttached', { frameId: 'outer', parentFrameId: 'parent' });
  assert.equal(await visit('removed-root'), 'Fetch.failRequest');
  cdp.emit('Page.frameAttached', { frameId: 'outer', parentFrameId: 'parent' });
  assert.equal(await visit('live'), 'Fetch.continueRequest');
  assert.equal(closed, 4);
  assert.equal(allowed.length, 1);
  assert.deepEqual(failures.map(e => e.code), Array(3).fill('POLICY_DENIED'));
  await gate.close();
});

test('Chromium joins overlapping renderer trees in either order and rejects conflicting roots', async t => {
  const allowed = [];
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async r => { allowed.push(r); });
  await bind();
  const page = gate.page;
  const outer = { page: () => page, parentFrame: () => ({}), isDetached: () => false };
  const inner = { ...outer, parentFrame: () => outer };
  const frames = [outer, inner];
  page.frames = () => frames;
  let closed = 0, parentId = 'outer';
  page.context().newCDPSession = async frame => ({
    send: async () => ({ frameTree: frame === outer
      ? { frame: { id: 'outer', parentId: 'main' }, childFrames: [{ frame: { id: 'inner', parentId: 'outer' } }] }
      : { frame: { id: 'inner', parentId }, childFrames: [{ frame: { id: 'leaf', parentId: 'inner' } }] } }),
    detach: async () => { closed++; },
  });
  const visit = async id => {
    protocol.emit(paused, { ...event(id), frameId: 'leaf' });
    await gate.idle();
    return calls.at(-1);
  };
  assert.equal(await visit('outer-first'), 'Fetch.continueRequest');
  frames.reverse();
  assert.equal(await visit('inner-first'), 'Fetch.continueRequest');
  parentId = 'other';
  assert.equal(await visit('conflicting'), 'Fetch.failRequest');
  parentId = 'leaf';
  assert.equal(await visit('cycle'), 'Fetch.failRequest');
  assert.equal(allowed.length, 2);
  assert.deepEqual(failures.map(e => e.code), ['POLICY_DENIED', 'POLICY_DENIED']);
  assert.equal(closed, 7);
  await gate.close();
});

for (const change of ['remove', 'reuse', 'isolated']) {
  test('Chromium rechecks document ownership after authorization on ' + change, { timeout: 5000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async () => {
      entered.resolve();
      await release.promise;
    });
    const { cdp } = await bind();
    const page = gate.page;
    let detached = false;
    const frame = { page: () => page, parentFrame: () => ({}), isDetached: () => detached };
    page.frames = () => [frame];
    page.context().newCDPSession = async () => ({
      send: async () => ({ frameTree: { frame: { id: 'outer', parentId: 'main' },
        childFrames: [{ frame: { id: 'leaf', parentId: 'outer' } }] } }),
      detach: async () => {},
    });
    const attach = () => {
      cdp.emit('Page.frameAttached', { frameId: 'outer', parentFrameId: 'main' });
      if (change !== 'isolated') cdp.emit('Page.frameAttached', { frameId: 'leaf', parentFrameId: 'outer' });
    };
    attach();
    protocol.emit(paused, { ...event('delayed'), frameId: 'leaf' });
    await entered.promise;
    if (change === 'isolated') detached = true;
    else cdp.emit('Page.frameDetached', { frameId: 'outer', reason: 'remove' });
    if (change === 'reuse') attach();
    release.resolve();
    await gate.idle();
    assert.equal(calls.at(-1), 'Fetch.failRequest');
    assert.deepEqual(failures.map(e => e.code), ['POLICY_DENIED']);
    assert.equal(gate.pending.size, 0);
    detached = false;
    if (change === 'remove') attach();
    protocol.emit(paused, { ...event('fresh'), frameId: 'leaf' });
    await gate.idle();
    assert.equal(calls.at(-1), 'Fetch.continueRequest');
    await gate.close();
  });
}

test('Chromium rejects an isolated root that contradicts its recorded parent', async t => {
  const allowed = [];
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async r => { allowed.push(r); });
  const { cdp } = await bind();
  const page = gate.page;
  for (const frameId of ['left', 'right'])
    cdp.emit('Page.frameAttached', { frameId, parentFrameId: 'main' });
  cdp.emit('Page.frameAttached', { frameId: 'outer', parentFrameId: 'left' });
  page.frames = () => [{ page: () => page, parentFrame: () => ({}), isDetached: () => false }];
  let parentId = 'right';
  page.context().newCDPSession = async () => ({
    send: async () => ({ frameTree: { frame: { id: 'outer', parentId },
      childFrames: [{ frame: { id: 'leaf', parentId: 'outer' } }] } }),
    detach: async () => {},
  });
  for (parentId of ['right', 'left']) {
    protocol.emit(paused, { ...event(parentId), frameId: 'leaf' });
    await gate.idle();
    assert.equal(calls.at(-1), parentId === 'left' ? 'Fetch.continueRequest' : 'Fetch.failRequest');
  }
  assert.equal(allowed.length, 1);
  assert.deepEqual(failures.map(e => e.code), ['POLICY_DENIED']);
  await gate.close();
});

test('Chromium preserves an isolated session cleanup failure after page replacement', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium');
  await bind();
  const page = gate.page;
  page.frames = () => [{ page: () => page, parentFrame: () => ({}), isDetached: () => false }];
  page.context().newCDPSession = async () => ({
    send: async () => ({ frameTree: { frame: { id: 'outer', parentId: 'main' } } }),
    detach: async () => {
      entered.resolve();
      await release.promise;
      throw new CollectorError('STORAGE_ERROR', 'journal', 'Failed detach write.');
    },
  });
  protocol.emit(paused, { ...event('old'), frameId: 'outer' });
  await entered.promise;
  try { await bind(); } finally { release.resolve(); }
  await gate.idle();
  protocol.emit(paused, event('old'));
  await gate.idle();
  assert.equal(calls.at(-1), 'Fetch.continueRequest');
  assert.deepEqual(failures, []);
  await assert.rejects(gate.close(), { code: 'STORAGE_ERROR', stage: 'journal' });
});

test('Chromium revokes a probed child even while its isolated parent survives', async t => {
  let remove;
  const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async () => {
    await tick();
    if (remove) remove();
  });
  const { cdp } = await bind();
  const page = gate.page;
  page.frames = () => [{ page: () => page, parentFrame: () => ({}), isDetached: () => false }];
  page.context().newCDPSession = async () => ({
    send: async () => ({ frameTree: { frame: { id: 'outer', parentId: 'main' },
      childFrames: [{ frame: { id: 'inner', parentId: 'outer' },
        childFrames: [{ frame: { id: 'leaf', parentId: 'inner' } }] }] } }),
    detach: async () => {},
  });
  for (const frameId of ['inner', 'leaf', 'sibling']) {
    remove = () => cdp.emit('Page.frameDetached', { frameId, reason: 'remove' });
    protocol.emit(paused, { ...event(frameId), frameId: 'leaf' });
    await gate.idle();
    assert.equal(calls.at(-1), frameId === 'sibling' ? 'Fetch.continueRequest' : 'Fetch.failRequest', frameId);
    assert.equal(gate.frameProbes.size, 0);
  }
  assert.deepEqual(failures.map(e => e.code), ['POLICY_DENIED', 'POLICY_DENIED']);
  await gate.close();
});

for (const change of ['leaf', 'ancestor', 'sibling', 'reparent', 'cleanup', 'second detach']) {
  test('Chromium rechecks isolated descendants after a renderer-only detach of ' + change, async t => {
    let lost = false, opened = 0, closed = 0;
    const { gate, bind, calls, failures, protocol } = await fixture(t, 'chromium', async () => {
      await tick();
      lost = true;
      page.emit('framedetached', child);
    });
    await bind();
    const page = gate.page;
    const outer = { page: () => page, parentFrame: () => ({}), isDetached: () => false };
    const child = { ...outer, parentFrame: () => outer, isDetached: () => lost };
    page.frames = () => lost ? [outer] : [outer, child];
    page.context().newCDPSession = async frame => {
      assert.equal(frame, outer);
      opened++;
      const parent = lost && change === 'reparent' ? 'other' : 'inner';
      const leaf = { frame: { id: 'leaf', parentId: parent } };
      const subtree = { frame: { id: parent, parentId: 'outer' },
        childFrames: lost && change === 'leaf' ? [] : [leaf] };
      return {
        send: async () => ({ frameTree: { frame: { id: 'outer', parentId: 'main' },
          childFrames: lost && change === 'ancestor' ? [] : [subtree] } }),
        detach: async () => {
          closed++;
          if (lost && change === 'second detach') page.emit('framedetached', child);
          if (lost && change === 'cleanup') throw new CollectorError('STORAGE_ERROR', 'journal', 'Release failed.');
        },
      };
    };
    // Only the renderer and Playwright see this detach. The top CDP session stays silent.
    protocol.emit(paused, { ...event('old'), frameId: 'leaf' });
    await gate.idle();
    assert.equal(calls.at(-1), change === 'sibling' ? 'Fetch.continueRequest' : 'Fetch.failRequest');
    assert.deepEqual(failures.map(e => e.code), change === 'sibling' ? [] :
      [change === 'cleanup' ? 'STORAGE_ERROR' : 'POLICY_DENIED']);
    assert.equal(opened, 2);
    assert.equal(closed, opened);
    assert.equal(gate.frameProbes.size, 0);
    assert.equal(gate.pending.size, 0);
    await gate.close();
    assert.equal(page.listenerCount('framedetached'), 0);
  });
}

for (const stage of ['open', 'read', 'detach', 'missing', 'live', 'storage', 'unexpected']) {
  test('Chromium handles an isolated frame probe during ' + stage, async t => {
    const authorize = t.mock.fn(async () => {});
    const { gate, bind, protocol, calls, failures } = await fixture(t, 'chromium', authorize);
    await bind();
    const page = gate.page;
    let gone = false, opened = 0, released = 0, reads = 0;
    const target = { page: () => page, parentFrame: () => ({}), isDetached: () => false };
    const other = { ...target, isDetached: () => gone };
    page.frames = () => [other, target];
    const closed = method => {
      if (!gone && stage !== 'live') {
        gone = true;
        page.emit('framedetached', other);
      }
      return new Error(method + ': Target page, context or browser has been closed');
    };
    page.context().newCDPSession = async frame => {
      if (frame === other && stage === 'open') throw closed('browserContext.newCDPSession');
      opened++;
      return {
        async send() {
          if (frame === other && !['detach', 'missing'].includes(stage)) throw closed('cdpSession.send');
          if (frame === target) reads++;
          const id = frame === other ? 'other' : 'target';
          const hasLeaf = (frame === other) === (stage === 'missing');
          return { frameTree: { frame: { id, parentId: 'main' },
            childFrames: hasLeaf ? [{ frame: { id: 'leaf', parentId: id } }] : [] } };
        },
        async detach() {
          released++;
          if (frame !== other || stage === 'live') return;
          if (stage === 'storage') throw new CollectorError('STORAGE_ERROR', 'journal', 'Release failed.');
          if (stage === 'unexpected') throw new Error('Unexpected release failure.');
          throw closed('cdpSession.detach');
        },
      };
    };
    protocol.emit(paused, { ...event(), frameId: 'leaf' });
    await gate.idle();
    const error = { missing: 'POLICY_DENIED', live: 'POLICY_DENIED', storage: 'STORAGE_ERROR', unexpected: 'INTERNAL_ERROR' }[stage];
    assert.deepEqual(calls, ['Fetch.enable', error ? 'Fetch.failRequest' : 'Fetch.continueRequest']);
    assert.deepEqual(failures.map(e => e.code), error ? [error] : []);
    assert.equal(authorize.mock.callCount(), error ? 0 : 1);
    assert.equal(reads, error ? Number(stage === 'missing') : 2);
    assert.equal(released, opened);
    assert.equal(gate.frameProbes.size + gate.pending.size, 0);
    await gate.close();
  });
}

for (const change of ['attach', 'remove', 'reuse', 'conflict']) {
  test('Chromium reconciles the initial frame snapshot on ' + change, async t => {
    const authorize = t.mock.fn(async () => {});
    const { gate, bind, protocol, calls, failures } = await fixture(t, 'chromium', authorize);
    const old = { frame: { id: 'outer', parentId: change === 'conflict' ? 'foreign' : 'main' },
      childFrames: [{ frame: { id: 'old', parentId: 'outer' } }] };
    await bind(t.signal, method => {
      if (method !== 'Page.getFrameTree') return;
      const cdp = gate.ownerSession;
      if (change === 'remove' || change === 'reuse')
        cdp.emit('Page.frameDetached', { frameId: 'outer', reason: 'remove' });
      if (change === 'attach' || change === 'reuse') {
        cdp.emit('Page.frameAttached', { frameId: 'outer', parentFrameId: 'main' });
        cdp.emit('Page.frameDetached', { frameId: 'outer', reason: 'swap' });
        cdp.emit('Page.frameAttached', { frameId: 'fresh', parentFrameId: 'outer' });
      }
    }, { frame: { id: 'main' }, childFrames: change === 'attach' ? [] : [old] });
    gate.page.frames = () => [];
    const active = change === 'attach' || change === 'reuse';
    for (const frameId of ['old', 'outer', 'fresh', 'main']) {
      const allowed = frameId === 'main' || (frameId !== 'old' && active);
      protocol.emit(paused, { ...event(frameId), frameId });
      await gate.idle();
      assert.equal(calls.at(-1), allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', frameId);
    }
    assert.deepEqual(authorize.mock.calls.map(c => c.arguments[0].main_document), active ? [false, false, true] : [true]);
    assert.deepEqual(failures.map(e => e.code), Array(active ? 1 : 3).fill('POLICY_DENIED'));
    await gate.close();
  });
}
