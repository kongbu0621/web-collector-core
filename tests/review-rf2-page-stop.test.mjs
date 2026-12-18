import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CollectorError, validateConfig } from '../dist/index.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const steps = ['page', 'bind', 'goto', 'marker', 'content', 'click', 'scroll', 'wait',
  'idle', 'final-marker', 'final-content', 'screenshot', 'frame', 'last-frame', 'context', 'save'];

// Let an in-flight operation finish successfully after a stop. A real browser
// can still be connected until the asynchronous interrupt completes.
function fixturePage(t, cut, fault) {
  const persistent = ['frame', 'last-frame', 'context', 'save'].includes(cut);
  const config = validateConfig(source({
    mode: 'browser', respect_robots_txt: false,
    browser: { auth_selector: '.marker', wait_selector: 'h1', actions: [
      { type: 'click', selector: 'button' }, { type: 'scroll', pixels: 1 },
    ] },
    ...(persistent ? { session_ref: 'fixture' } : {
      evidence: { screenshot: true, max_bytes: 10000, max_files: 2, retain_seconds: 60 },
    }),
  }));
  const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' },
    { ensureRobots: async () => {} }, '.');
  t.after(() => backend.close());
  const generation = backend.generation, control = new AbortController();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [], cleanup = [];
  const failure = stage => new CollectorError('STORAGE_ERROR', stage, 'Write failed.');
  async function step(name, value) {
    calls.push(name);
    if (name === cut) {
      entered.resolve();
      await release.promise;
      if (fault === 'current') throw failure(name);
    }
    return value;
  }
  const frame = name => ({ url: () => url, evaluate: () => step(name, null), isDetached: () => false });
  const page = Object.assign(new EventEmitter(), {
    url: () => url, goto: () => step('goto'),
    content: () => step(calls.includes('content') ? 'final-content' : 'content', '<h1>ok</h1>'),
    locator: () => ({
      count: () => step(calls.includes('marker') ? 'final-marker' : 'marker', 0),
      click: () => step('click'), first: () => ({ waitFor: () => step('wait') }),
    }),
    mouse: { wheel: () => step('scroll') },
    screenshot: () => step('screenshot', Buffer.alloc(1)),
    frames: () => [frame('frame'), frame('last-frame')],
    close: async () => {
      cleanup.push('page');
      if (fault === 'release' || fault === 'current') throw failure('release');
    },
  });
  Object.assign(generation, { start: async () => {}, context: {
    newPage: () => step('page', page), cookies: () => step('context', []),
    unrouteAll: async () => { cleanup.push('routes'); },
  } });
  Object.assign(generation.gate, {
    bind: () => step('bind'), unbind: async () => {},
    idle: async () => {
      if (!calls.includes('page') || cleanup.includes('page')) cleanup.push('drain');
      else if (!calls.includes('idle')) await step('idle');
    },
  });
  generation.session.save = () => step('save');
  const expected = steps.slice(0, steps.indexOf(cut) + 1).filter(name => !persistent || name !== 'screenshot');
  const fetch = () => backend.fetch(url, control.signal);
  const checkCleanup = () => {
    assert.deepEqual(cleanup, ['page', 'drain', 'routes']);
    assert.deepEqual(page.eventNames(), []);
    assert.equal(backend.requestSignal, undefined);
    assert.equal(backend.guardFailure, undefined);
    assert.equal(backend.authorizeRequest, undefined);
  };
  return { fetch, control, entered, release, calls, expected, checkCleanup, session: generation.session, backend, page };
}

test('RF2a pre-cancelled page issues no policy work', async t => {
  const f = fixturePage(t);
  const policy = t.mock.method(f.backend.policy, 'ensureRobots');
  f.control.abort();
  await assert.rejects(f.fetch(), { code: 'CANCELLED' });
  assert.equal(policy.mock.callCount(), 0);
  assert.deepEqual(f.calls, []);
  assert.equal(f.backend.requestSignal, undefined);
});

test('RF2a stop while installing the last page listener prevents navigation', async t => {
  const f = fixturePage(t);
  const registering = name => {
    if (name === 'dialog') {
      f.page.off('newListener', registering);
      f.control.abort();
    }
  };
  f.page.on('newListener', registering);
  await assert.rejects(f.fetch(), { code: 'CANCELLED' });
  f.checkCleanup();
  assert.deepEqual(f.calls, ['page', 'bind']);
});

for (const cut of steps) for (const stop of ['PAUSED', 'CANCELLED']) {
  test('RF2a page stops after ' + cut + ' on ' + stop, { timeout: 5000 }, async t => {
    const f = fixturePage(t, cut);
    const work = f.fetch();
    await f.entered.promise;
    f.control.abort(new CollectorError(stop, 'runtime', 'Stopped.'));
    f.release.resolve();
    await assert.rejects(work, { code: stop });
    f.checkCleanup();
    assert.deepEqual(f.calls, f.expected);
    if (cut !== 'save') assert.equal(f.session.state.browser_state, undefined);
  });
}

for (const [cut, fault] of [['page', 'release'], ['content', 'release'], ['context', 'release'],
  ['goto', 'current'], ['wait', 'current'], ['frame', 'current'], ['save', 'current']]) {
  test('RF2a page keeps ' + fault + ' storage failure at ' + cut, { timeout: 5000 }, async t => {
    const f = fixturePage(t, cut, fault);
    const work = f.fetch();
    await f.entered.promise;
    f.control.abort();
    f.release.resolve();
    await assert.rejects(work, { code: 'STORAGE_ERROR', stage: fault === 'release' ? 'release' : cut });
    f.checkCleanup();
    assert.deepEqual(f.calls, f.expected);
  });
}

test('RF2a unstopped page completes the actions and saves once', async t => {
  const f = fixturePage(t);
  assert.equal((await f.fetch()).status, 200);
  f.checkCleanup();
  assert.deepEqual(f.calls, steps);
});

for (const cut of ['page', 'content', 'context']) {
  test('RF2a browser deadline stops further work after ' + cut, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixturePage(t, cut);
    const work = f.fetch();
    await f.entered.promise;
    t.mock.timers.tick(30000);
    f.release.resolve();
    await assert.rejects(work, { code: 'TIMEOUT', stage: 'browser' });
    f.checkCleanup();
    assert.deepEqual(f.calls, f.expected);
  });
}
