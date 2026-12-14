import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CollectorError, validateConfig } from '../dist/index.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const image = { url: 'https://127.0.0.1/image', method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0 };

function fixturePage(t, step) {
  const config = validateConfig(source({ mode: 'browser', session_ref: 'fixture', session_clear_on_auth_failure: true }));
  const calls = [], control = new AbortController();
  const policy = {
    ensureRobots: async (target, signal) => {
      if (target.href !== url) { calls.push('robots'); await step('robots', signal); }
    },
    pace: async (_, signal) => { calls.push('pace'); await step('pace', signal); },
  };
  const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' }, policy, '.',
    () => calls.push('count'));
  t.after(() => backend.close());
  const generation = backend.generation;
  const page = Object.assign(new EventEmitter(), {
    url: () => url, content: async () => '<h1>Fixture</h1>', frames: () => [], goto: async () => {},
    close: async () => { calls.push('close'); },
  });
  Object.assign(generation, { start: async () => {}, context: {
    newPage: async () => page, cookies: async () => [], unrouteAll: async () => {},
  } });
  Object.assign(generation.gate, { bind: async () => {}, unbind: async () => {}, idle: async () => {} });
  generation.session.save = async () => {};
  const fetch = () => backend.fetch(url, control.signal);
  const dispatch = path => (path === 'gate' ? generation.gate.authorize(image)
    : generation.proxy.authorize(new URL('http://127.0.0.1/image'), {}))
    .then(() => 'accepted', error => error.code);
  const cleaned = () => {
    assert.deepEqual(page.eventNames(), []);
    assert.equal(backend.authorizeRequest, undefined);
    assert.equal(backend.requestSignal, undefined);
    assert.equal(backend.dispatchSignal, undefined);
    assert.equal(backend.guardFailure, undefined);
    assert.equal(backend.network_requests, calls.filter(c => c === 'count').length);
  };
  return { generation, backend, page, control, calls, fetch, dispatch, cleaned };
}

// Trigger a subresource after the last idle wait. Hold the first check while
// a second request queues behind it, then let the page release its binding.
for (const path of ['gate', 'proxy']) for (const cut of ['robots', 'pace']) {
  for (const scenario of ['active', 'close', 'queue', 'PAUSED', 'CANCELLED', 'STORAGE_ERROR', 'RATE_LIMITED']) {
    test('RF2a dispatch stop ' + path + ' ' + cut + ' ' + scenario, { timeout: 5000 }, async t => {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const caller = ['PAUSED', 'CANCELLED'].includes(scenario);
      const fault = ['STORAGE_ERROR', 'RATE_LIMITED'].includes(scenario);
      let pending, held, abortedAtReturn;
      const f = fixturePage(t, async (name, signal) => {
        if (name !== cut || held) return;
        held = signal;
        entered.resolve();
        await release.promise;
        abortedAtReturn = signal.aborted;
        if (fault) throw new CollectorError(scenario, 'in-flight', 'Check failed.');
      });
      f.generation.session.save = async () => {
        const first = f.dispatch(path);
        await entered.promise;
        pending = Promise.all(scenario === 'queue' ? [first, f.dispatch(path)] : [first]);
        if (scenario === 'active') { release.resolve(); await pending; }
        if (caller) f.control.abort(new CollectorError(scenario, 'runtime', 'Stopped.'));
      };
      const close = f.page.close;
      f.page.close = async () => {
        await close();
        release.resolve();
      };
      const work = f.fetch();
      if (caller || fault) await assert.rejects(work, { code: scenario, stage: caller ? 'runtime' : 'in-flight' });
      else assert.equal((await work).status, 200);
      const expected = scenario === 'active' ? 'accepted' : caller || fault ? scenario : 'POLICY_DENIED';
      assert.deepEqual(await pending, scenario === 'queue' ? [expected, expected] : [expected]);
      assert.equal(abortedAtReturn, caller || (cut === 'pace' && scenario !== 'active'));
      const steps = ['robots'];
      if (cut === 'pace' || scenario === 'active') steps.push('pace');
      if (scenario === 'active' && path === 'gate') steps.push('count');
      assert.deepEqual(f.calls, [...steps, 'close']);
      f.cleaned();
    });
  }
}

for (const path of ['gate', 'proxy']) for (const at of ['start', 'newPage', 'unbind', 'close', 'drain', 'invalidate']) {
  test('RF2a unowned dispatch ' + path + ' at ' + at, async t => {
    const f = fixturePage(t, async () => {});
    const { generation, page } = f;
    let result, closing = false;
    const attempt = async () => { result = await f.dispatch(path); };
    generation.start = async () => { if (at === 'start') await attempt(); };
    generation.context.newPage = async () => { if (at === 'newPage') await attempt(); return page; };
    generation.gate.unbind = async () => { closing = true; if (at === 'unbind') await attempt(); };
    const close = page.close;
    page.close = async () => { await close(); if (at === 'close') await attempt(); };
    generation.gate.idle = async () => { if (closing && at === 'drain') await attempt(); };
    if (at === 'invalidate') {
      page.goto = async () => { throw new CollectorError('AUTH_REQUIRED', 'browser', 'Login required.'); };
      generation.session.invalidate = attempt;
      await assert.rejects(f.fetch(), { code: 'AUTH_REQUIRED' });
    } else assert.equal((await f.fetch()).status, 200);
    assert.equal(result, 'POLICY_DENIED');
    assert.deepEqual(f.calls, ['close']);
    f.cleaned();
  });
}

test('RF2a a saved dispatch callback cannot use the next page', async t => {
  const f = fixturePage(t, async () => {});
  let previous, outcome;
  f.generation.session.save = async () => {
    if (previous) outcome = await previous(image).then(() => 'accepted', error => error.code);
    previous = f.backend.authorizeRequest;
  };
  assert.equal((await f.fetch()).status, 200);
  f.cleaned();
  assert.equal((await f.fetch()).status, 200);
  assert.equal(outcome, 'POLICY_DENIED');
  assert.deepEqual(f.calls, ['close', 'close']);
  f.cleaned();
});
