import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { CollectorError } from '../dist/contracts/errors.js';

function fixture(t, backend = 'chromium', failedClose = false) {
  const gate = new BrowserRequestGate(backend, async () => {}, () => {});
  t.after(() => failedClose ? assert.rejects(gate.close(), { code: 'INTERNAL_ERROR' }) : gate.close());
  return gate;
}

function pageFixture(id, onSend = async () => {}) {
  const calls = [];
  let acquired = 0, detached = 0;
  const session = Object.assign(new EventEmitter(), {
    async send(method) {
      calls.push(method);
      await onSend(method);
      return { frameTree: { frame: { id }, childFrames: [{ frame: { id: id + '-child' } }] } };
    },
    async detach() { detached++; },
  });
  const context = {
    browser: () => ({ isConnected: () => true }),
    newCDPSession: async () => { acquired++; return session; },
  };
  const page = { context: () => context, isClosed: () => false };
  return { page, session, calls, counts: () => [acquired, detached] };
}

const commands = ['Page.enable', 'Page.getFrameTree', 'Network.setCacheDisabled'];

function released(gate) {
  assert.equal(gate.page, undefined);
  assert.equal(gate.ownerSession, undefined);
  assert.equal(gate.mainFrame, '');
  assert.deepEqual([...gate.ownedFrames.keys()], []);
}

async function nextPage(gate) {
  const next = pageFixture('next');
  await gate.bind(next.page, new AbortController().signal);
  assert.deepEqual(next.calls, commands);
  assert.deepEqual([...gate.ownedFrames.keys()], ['next', 'next-child']);
  await gate.unbind();
  assert.deepEqual(next.counts(), [1, 1]);
  assert.deepEqual(next.session.eventNames(), []);
}

for (const backend of ['chromium', 'camoufox']) {
  test('RF2b immediate unbind cancels queued ' + backend + ' page setup', async t => {
    const gate = fixture(t, backend), first = pageFixture('first');
    if (backend === 'camoufox') gate.readyResolve();
    let evaluations = 0;
    first.page.evaluate = async () => { evaluations++; throw new Error('Unexpected evaluation'); };
    const work = gate.bind(first.page, t.signal);
    const outcome = assert.rejects(work, { code: 'CANCELLED' });
    const release = gate.unbind();
    assert.equal(gate.unbind(), release);
    await release;
    await outcome;
    assert.equal(evaluations, 0);
    assert.deepEqual(first.counts(), [0, 0]);
    released(gate);
    if (backend === 'chromium') await nextPage(gate);
  });
}

for (const fail of [false, true]) {
  test('RF2b unbind during page handoff joins previous detach, failure=' + fail, async t => {
    const gate = fixture(t, 'chromium', fail), prior = pageFixture('prior'), next = pageFixture('next');
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    prior.session.detach = async () => {
      entered.resolve();
      await resume.promise;
      if (fail) throw new Error('Failed detach');
    };
    await gate.bind(prior.page, t.signal);
    const work = gate.bind(next.page, t.signal).catch(error => error);
    await entered.promise;
    let finished = false;
    const release = gate.unbind().catch(error => error).finally(() => { finished = true; });
    await tick();
    const early = finished;
    resume.resolve();
    const result = await release;
    assert.equal(early, false);
    assert.equal(result?.code, fail ? 'INTERNAL_ERROR' : undefined);
    assert.equal((await work)?.code, fail ? 'INTERNAL_ERROR' : 'CANCELLED');
    assert.deepEqual(next.counts(), [0, 0]);
    assert.deepEqual(prior.session.eventNames(), []);
    released(gate);
    if (!fail) await nextPage(gate);
    else await assert.rejects(gate.close(), { code: 'INTERNAL_ERROR' });
  });
}

for (const cut of commands) for (const action of ['unbind', 'close', 'pause']) {
  test('RF2b ' + action + ' during ' + cut + ' stops remaining page setup', async t => {
    const gate = fixture(t), control = new AbortController();
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const current = pageFixture('old', async method => {
      if (method === cut) { entered.resolve(); await resume.promise; }
    });
    const work = gate.bind(current.page, control.signal).catch(error => error);
    await entered.promise;
    if (action === 'pause') control.abort(new CollectorError('PAUSED', 'runtime', 'Paused.'));
    const release = action === 'close' ? gate.close() : action === 'unbind' ? gate.unbind() : undefined;
    resume.resolve();
    assert.equal((await work)?.code, action === 'pause' ? 'PAUSED' : 'CANCELLED');
    await (release ?? gate.unbind());
    assert.deepEqual(current.calls, commands.slice(0, commands.indexOf(cut) + 1));
    assert.deepEqual(current.counts(), [1, 1]);
    assert.deepEqual(current.session.eventNames(), []);
    released(gate);
    if (action !== 'close') await nextPage(gate);
  });
}

for (const level of ['browser', 'page']) {
  test('RF2b ' + level + ' listener can stop setup before the first command', async t => {
    const gate = fixture(t), current = pageFixture('first');
    const listener = level === 'browser' ? 'Fetch.requestPaused' : 'Page.frameDetached';
    const on = current.session.on.bind(current.session);
    current.session.on = (name, handler) => {
      on(name, handler);
      if (name === listener) void gate.close();
      return current.session;
    };
    const work = level === 'page' ? gate.bind(current.page, t.signal)
      : gate.attach({ newBrowserCDPSession: async () => current.session, isConnected: () => true });
    await assert.rejects(work, { code: 'CANCELLED' });
    await gate.close();
    assert.deepEqual(current.calls, []);
    assert.deepEqual(current.session.eventNames(), []);
  });

  test('RF2b ' + level + ' detach failure reports once without retaining the handle', async t => {
    const gate = fixture(t, 'chromium', true), current = pageFixture('first');
    let calls = 0;
    current.session.detach = async () => { calls++; throw new Error('Failed detach'); };
    if (level === 'page') await gate.bind(current.page, t.signal);
    else await gate.attach({ newBrowserCDPSession: async () => current.session, isConnected: () => true });
    const closing = gate.close();
    await assert.rejects(closing, { code: 'INTERNAL_ERROR' });
    assert.equal(gate.close(), closing);
    assert.equal(calls, 1);
    assert.deepEqual(current.session.eventNames(), []);
    assert.equal(gate.session, undefined);
    released(gate);
  });
}

test('RF2b page setup retains a storage failure concurrent with caller cancellation', async t => {
  const gate = fixture(t), control = new AbortController();
  const current = pageFixture('failed', async () => {
    control.abort();
    throw new CollectorError('STORAGE_ERROR', 'journal', 'Write failed.');
  });
  await assert.rejects(gate.bind(current.page, control.signal), { code: 'STORAGE_ERROR', stage: 'journal' });
  await gate.unbind();
  assert.deepEqual(current.counts(), [1, 1]);
  released(gate);
});

test('RF2b unbind detaches to unblock setup and joins the final reply', { timeout: 5000 }, async t => {
  const gate = fixture(t);
  const started = Promise.withResolvers(), detached = Promise.withResolvers(), reply = Promise.withResolvers();
  const current = pageFixture('first', async method => {
    if (method !== 'Page.enable') return;
    started.resolve();
    await detached.promise;
    await reply.promise;
  });
  current.session.detach = async () => { detached.resolve(); };
  const work = gate.bind(current.page, t.signal).catch(error => error);
  await started.promise;
  let finished = false;
  const release = gate.unbind().then(() => { finished = true; });
  await detached.promise;
  await tick();
  const early = finished;
  reply.resolve();
  await release;
  assert.equal(early, false);
  assert.equal((await work).code, 'CANCELLED');
  assert.deepEqual(current.calls, ['Page.enable']);
  released(gate);
  await nextPage(gate);
});
