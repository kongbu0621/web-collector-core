import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CollectorError, validateConfig } from '../dist/index.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const storage = stage => new CollectorError('STORAGE_ERROR', stage, 'Write failed.');

// The initial robots request runs before the browser starts. A failed check
// must leave the backend usable for a different origin in the same run.
for (const cut of ['401', 'abort', 'timeout']) {
  test('RF2a initial robots ' + cut + ' leaves the next page usable', async t => {
    const config = validateConfig(source({
      mode: 'browser', session_ref: 'fixture', session_clear_on_auth_failure: true, respect_robots_txt: true,
    }));
    const policy = new ImpitBackend(config);
    const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' }, policy, '.');
    t.after(() => backend.close());
    t.after(() => policy.close());
    const generation = backend.generation, control = new AbortController();
    const invalidations = t.mock.method(generation.session, 'invalidate');
    policy.client = { fetch: async address => {
      if (new URL(address).port) return new Response('User-agent: *\nAllow: /');
      if (cut === '401') return new Response('', { status: 401 });
      control.abort(cut === 'timeout' ? new CollectorError('TIMEOUT', 'browser', 'Deadline.') : undefined);
      return new Response('');
    } };
    const next = 'http://127.0.0.1:8080/page';
    const page = Object.assign(new EventEmitter(), {
      goto: async () => {}, url: () => next, frames: () => [], content: async () => '<h1>Next</h1>', close: async () => {},
    });
    // Exercise the real generation start and stop checks without launching a browser.
    const launch = t.mock.method(generation, 'initialize', async () => {
      generation.context = { newPage: async () => page, cookies: async () => [], unrouteAll: async () => {} };
    });
    generation.gate.bind = async () => {};
    await assert.rejects(backend.fetch(url, control.signal), {
      code: { '401': 'AUTH_REQUIRED', abort: 'CANCELLED', timeout: 'TIMEOUT' }[cut],
    });
    assert.equal(launch.mock.callCount(), 0);
    assert.equal(invalidations.mock.callCount(), 0);
    assert.equal((await backend.fetch(next, new AbortController().signal)).url, next);
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(page.eventNames().length, 0);
  });
}

for (const path of ['gate', 'proxy', 'gate with page 401']) {
  test('RF2a anonymous robots auth during ' + path, async t => {
    const config = validateConfig(source({
      mode: 'browser', session_ref: 'fixture', session_clear_on_auth_failure: true, respect_robots_txt: true,
    }));
    const auth = new CollectorError('AUTH_REQUIRED', 'http', 'Authentication required.');
    const policy = { ensureRobots: async target => { if (target.href !== url) throw auth; } };
    const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' }, policy, '.');
    t.after(() => backend.close());
    const generation = backend.generation;
    const invalidations = t.mock.method(generation.session, 'invalidate');
    const page = Object.assign(new EventEmitter(), {
      goto: async () => {
        if (path === 'proxy') return generation.proxy.authorize(new URL('http://127.0.0.1/image'), {});
        try {
          await generation.gate.authorize({ url: 'https://127.0.0.1/image', method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0 });
        } catch (error) { generation.gate.fail(error); }
      },
      close: async () => {
        if (path === 'gate with page 401') page.emit('response', {
          request: () => ({ isNavigationRequest: () => false }), status: () => 401, headers: () => ({}),
        });
      },
    });
    generation.start = async () => {};
    generation.context = { newPage: async () => page, unrouteAll: async () => {} };
    generation.gate.bind = async () => {};
    await assert.rejects(backend.fetch(url, new AbortController().signal), { code: 'AUTH_REQUIRED' });
    assert.equal(invalidations.mock.callCount(), path === 'gate with page 401' ? 1 : 0);
    assert.deepEqual(page.eventNames(), []);
  });
}

// Deliver real page events before goto resolves and while close still owns
// the listeners. Session invalidation and cooldown writes are independent.
async function checkPage(t, before, closing, expected, options = {}) {
  const control = new AbortController();
  const writes = [], trace = [];
  const config = validateConfig(source({
    mode: 'browser', respect_robots_txt: false, session_ref: 'fixture',
    session_clear_on_auth_failure: options.clear ?? true,
  }));
  const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' },
    { ensureRobots: async () => {} }, '.', () => {}, delay => {
      writes.push(delay);
      if (options.cooldown) throw options.cooldown;
    });
  t.after(() => backend.close());
  const generation = backend.generation;
  const page = Object.assign(new EventEmitter(), {
    url: () => url, content: async () => '<h1>Fixture</h1>', frames: () => [],
    goto: async () => { trace.push('goto'); deliver(before); },
    close: async () => {
      trace.push('close');
      deliver(closing);
      if (options.release) throw options.release;
    },
  });
  function deliver(events) {
    for (const event of events) {
      if (event === 'BROWSER_CRASH') page.emit('crash');
      else if (event instanceof CollectorError) backend.guardFailure(event);
      else if (['PAUSED', 'CANCELLED', 'BUDGET_EXCEEDED'].includes(event))
        control.abort(new CollectorError(event, 'runtime', 'Stopped.'));
      else if (typeof event === 'string') backend.guardFailure(new CollectorError(event, 'fixture', 'Page failed.'));
      else page.emit('response', {
        request: () => ({ isNavigationRequest: () => false }),
        status: () => event.status, headers: () => ({ 'retry-after': String(event.seconds) }),
      });
    }
  }
  Object.assign(generation, { start: async () => {}, context: {
    newPage: async () => page, cookies: async () => [], unrouteAll: async () => {},
  } });
  Object.assign(generation.gate, { bind: async () => {}, unbind: async () => {}, idle: async () => {} });
  generation.session.save = async () => { trace.push('save'); };
  generation.session.invalidate = async () => {
    trace.push('invalidate');
    if (options.invalidate) throw options.invalidate;
  };
  const work = backend.fetch(url, control.signal);
  if (expected) await assert.rejects(work, error => {
    assert.equal(error.code, expected);
    if (options.stage) assert.equal(error.stage, options.stage);
    if (expected === 'RATE_LIMITED') assert.equal(error.retry_after_ms, options.delay ?? 120000);
    assert.doesNotMatch(error.message, /private detail/);
    return true;
  });
  else assert.equal((await work).status, 200);
  const events = [...before, ...closing];
  assert.deepEqual(writes, events.filter(e => e.status === 429).map(e => e.seconds * 1000));
  const invalidate = options.clear !== false && events.some(e => e.status === 401);
  assert.deepEqual(trace, ['goto', ...(before.length ? [] : ['save']), 'close', ...(invalidate ? ['invalidate'] : [])]);
  assert.deepEqual(page.eventNames(), []);
  assert.equal(backend.guardFailure, undefined);
  assert.equal(backend.requestSignal, undefined);
}

const auth = { status: 401 }, limited = { status: 429, seconds: 120 }, zero = { status: 429, seconds: 0 };
for (const first of ['BROWSER_CRASH', 'NETWORK_ERROR', 'TIMEOUT', 'CONTENT_INVALID', 'BLOCKED', 'CAPABILITY_UNAVAILABLE']) {
  for (const [response, expected] of [[auth, 'AUTH_REQUIRED'], [limited, 'RATE_LIMITED']]) {
    test('RF2a goto ' + first + ' then ' + response.status, t => checkPage(t, [first, response], [], expected));
    test('RF2a close ' + first + ' then ' + response.status, t => checkPage(t, [first], [response], expected));
  }
}

test('RF2a close reports both crash and limit', t => checkPage(t, [], ['BROWSER_CRASH', limited], 'RATE_LIMITED'));
test('RF2a crash alone stays a crash', t => checkPage(t, ['BROWSER_CRASH'], [], 'BROWSER_CRASH'));
test('RF2a no status completes normally', t => checkPage(t, [], [], undefined));
test('RF2a auth then limit', t => checkPage(t, [auth], [limited], 'RATE_LIMITED'));
test('RF2a limit then auth', t => checkPage(t, [limited], [auth], 'RATE_LIMITED'));
test('RF2a auth clear disabled', t => checkPage(t, [auth], [limited], 'RATE_LIMITED', { clear: false }));
test('RF2a repeated auth invalidates once', t => checkPage(t, [auth], [auth], 'AUTH_REQUIRED'));
test('RF2a first retry zero', t => checkPage(t, [zero], [limited], 'RATE_LIMITED', { delay: 0 }));
test('RF2a last retry zero', t => checkPage(t, [limited], [zero], 'RATE_LIMITED'));
for (const stop of ['PAUSED', 'CANCELLED', 'BUDGET_EXCEEDED']) {
  test('RF2a ' + stop + ' before limit', t => checkPage(t, [stop], [limited, auth], stop));
  test('RF2a ' + stop + ' after limit', t => checkPage(t, [limited, stop], [auth], stop));
  test('RF2a close ' + stop + ' on a valid page', t => checkPage(t, [], [stop], stop));
  test('RF2a close ' + stop + ' before auth', t => checkPage(t, [], [stop, auth], stop));
  test('RF2a close ' + stop + ' after limit', t => checkPage(t, [], [limited, stop], stop));
  test('RF2a close ' + stop + ' after crash', t => checkPage(t, ['BROWSER_CRASH'], [stop], stop));
}
test('RF2a close pause retains the first failed write', t => checkPage(t, [], ['PAUSED', limited, auth],
  'STORAGE_ERROR', { cooldown: storage('journal'), invalidate: storage('later'), stage: 'journal' }));
test('RF2a close cancel retains a release failure', t => checkPage(t, [], ['CANCELLED'],
  'INTERNAL_ERROR', { release: new Error('private detail') }));
test('RF2a internal failure stays primary', t => checkPage(t, ['INTERNAL_ERROR'], [limited], 'INTERNAL_ERROR'));
test('RF2a first storage failure survives limit and release', t => checkPage(t, [storage('first')], [limited, auth],
  'STORAGE_ERROR', { cooldown: storage('later'), release: storage('release'), stage: 'first' }));
test('RF2a late limit write failure', t => checkPage(t, ['BROWSER_CRASH'], [limited, auth],
  'STORAGE_ERROR', { cooldown: storage('journal'), invalidate: storage('later'), stage: 'journal' }));
test('RF2a unclassified limit write failure', t => checkPage(t, [auth], [limited],
  'STORAGE_ERROR', { cooldown: new Error('private detail'), stage: 'storage' }));
test('RF2a invalidation write failure', t => checkPage(t, [limited], [auth],
  'STORAGE_ERROR', { invalidate: storage('invalidate'), stage: 'invalidate' }));
test('RF2a unclassified invalidation failure', t => checkPage(t, [auth], [limited],
  'STORAGE_ERROR', { invalidate: new Error('private detail'), stage: 'session' }));
test('RF2a release write failure', t => checkPage(t, [auth], [limited],
  'STORAGE_ERROR', { release: storage('release'), stage: 'release' }));
