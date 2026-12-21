import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { CollectorError, validateConfig } from '../dist/index.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { ImpitBackend, statusError } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const rate = stage => new CollectorError('RATE_LIMITED', stage, 'Cooling down.', true, 120000);
const storage = stage => new CollectorError('STORAGE_ERROR', stage, 'Write failed.');
const network = new CollectorError('NETWORK_ERROR', 'transport', 'Transport closed.');

function fixturePage(t, policy, config = validateConfig(source({ mode: 'browser' }))) {
  const writes = [], trace = [], control = new AbortController();
  const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' }, policy, '.',
    () => trace.push('dispatch'), delay => writes.push(delay));
  t.after(() => backend.close());
  const generation = backend.generation;
  const page = Object.assign(new EventEmitter(), {
    url: () => url, content: async () => '<h1>Fixture</h1>', frames: () => [],
    goto: async () => { trace.push('goto'); },
    close: async () => { trace.push('close'); },
  });
  Object.assign(generation, { start: async () => {}, context: {
    newPage: async () => page, cookies: async () => [], unrouteAll: async () => { trace.push('routes'); },
  } });
  Object.assign(generation.gate, { bind: async () => {}, unbind: async () => {}, idle: async () => {} });
  generation.session.save = async () => {};
  const fetch = () => backend.fetch(url, control.signal);
  const cleaned = () => {
    assert.deepEqual(trace, ['goto', 'close', 'routes']);
    assert.deepEqual(page.eventNames(), []);
    assert.equal(backend.guardFailure, undefined);
    assert.equal(backend.authorizeRequest, undefined);
    assert.equal(backend.requestSignal, undefined);
  };
  return { backend, generation, page, control, fetch, cleaned, writes };
}

// Start an asset check after the page's last idle wait. The page can unbind
// before the policy settles, so the transport need not notify the page again.
async function dispatchCase(t, path, stage, options = {}) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const error = options.error ?? rate(stage);
  const check = async () => { entered.resolve(); await release.promise; throw error; };
  const f = fixturePage(t, {
    ensureRobots: async target => { if (target.href !== url && stage === 'http') await check(); },
    pace: check,
  });
  let reported;
  const { page, backend, generation } = f;
  generation.session.save = async () => {
    const dispatch = path === 'gate'
      ? backend.authorizeRequest({ url: 'https://127.0.0.1/image', method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0 })
      : generation.proxy.authorize(new URL('http://127.0.0.1/image'), {});
    const done = dispatch.catch(cause => {
      reported = cause;
      if (options.relay) backend.guardFailure?.(cause);
    });
    await entered.promise;
    if (options.active) { release.resolve(); await done; }
    if (options.stop) f.control.abort(new CollectorError(options.stop, 'runtime', 'Stopped.'));
    if (options.crash) page.emit('crash');
  };
  const close = page.close;
  page.close = async () => {
    await close();
    release.resolve();
    if (options.cleanup) throw storage('cleanup');
  };
  const work = f.fetch();
  if (error === network) assert.equal((await work).status, 200);
  else if (options.cleanup) await assert.rejects(work, { code: 'STORAGE_ERROR', stage: 'cleanup' });
  else if (options.stop && error.code !== 'STORAGE_ERROR') await assert.rejects(work, { code: options.stop });
  else await assert.rejects(work, { code: error.code, stage: error.stage, retry_after_ms: error.retry_after_ms });
  assert.equal(reported, error);
  assert.deepEqual(f.writes, []);
  f.cleaned();
}

for (const path of ['gate', 'proxy']) {
  for (const stage of ['http', 'batch']) {
    for (const [name, options] of [
      ['unbound', {}], ['crash', { crash: true }], ['active', { active: true }],
      ['relayed', { active: true, relay: true }], ['cleanup', { cleanup: true }],
      ['pause', { stop: 'PAUSED' }], ['cancel', { stop: 'CANCELLED' }],
      ['write', { stop: 'CANCELLED', error: storage('journal') }], ['network', { error: network }],
    ]) test('RF2a dispatch ' + path + ' ' + stage + ' ' + name, { timeout: 5000 },
      t => dispatchCase(t, path, stage, options));
  }
}

for (const stage of ['unbind', 'drain', 'proxy']) {
  test('RF2a closing limit via ' + stage, async t => {
    const f = fixturePage(t, { ensureRobots: async () => {} });
    const error = rate('batch');
    let closing = false;
    f.generation.gate.unbind = async () => {
      closing = true;
      if (stage === 'unbind') f.backend.guardFailure?.(error);
    };
    f.generation.gate.idle = async () => {
      if (!closing) return;
      if (stage === 'drain') f.backend.guardFailure?.(error);
      if (stage === 'proxy') f.generation.proxy.last_error = error;
    };
    await assert.rejects(f.fetch(), { code: 'RATE_LIMITED', stage: 'batch' });
    assert.deepEqual(f.writes, []);
    f.cleaned();
  });
}

async function closingResponse(t, redirect) {
  const entered = Promise.withResolvers(), requests = [], deadlines = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/robots.txt') entered.resolve(res);
    else res.writeHead(429, { 'retry-after': '120' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const config = validateConfig(source({ mode: 'browser', respect_robots_txt: true,
    limits: { min_interval_ms: 0, http_timeout_ms: 8000 } }));
  const policy = new ImpitBackend(config, undefined, undefined, {
    get: () => 0, set: () => {}, limited: delay => deadlines.push(delay),
  });
  t.after(() => policy.close());
  await policy.start();
  const f = fixturePage(t, {
    ensureRobots: async (target, ...signals) => { if (target.href !== url) await policy.ensureRobots(target, ...signals); },
  }, config);
  let response, rejected;
  f.generation.session.save = async () => {
    const asset = new URL('http://127.0.0.1:' + server.address().port + '/image');
    const pending = f.generation.proxy.authorize(asset, {}).catch(error => { rejected = error; });
    response = await Promise.race([entered.promise, pending.then(() => { throw rejected; })]);
  };
  const close = f.page.close;
  f.page.close = async () => {
    await close();
    if (redirect) response.writeHead(302, { location: '/rules' }).end();
    else response.writeHead(429, { 'retry-after': '120' }).end();
  };
  if (redirect) assert.equal((await f.fetch()).status, 200);
  else await assert.rejects(f.fetch(), { code: 'RATE_LIMITED', stage: 'http', retry_after_ms: 120000 });
  assert.equal(rejected.code, redirect ? 'POLICY_DENIED' : 'RATE_LIMITED');
  assert.deepEqual(requests, ['/robots.txt']);
  assert.equal(policy.network_requests, 1);
  assert.deepEqual(deadlines, redirect ? [] : [120000]);
  assert.deepEqual(f.writes, []);
  f.cleaned();
}

test('RF2a closing robots response records a single cooldown', { timeout: 15000 }, t => closingResponse(t, false));
test('RF2a closing robots redirect never contacts the next URL', { timeout: 15000 }, t => closingResponse(t, true));

// A 401 or 429 owns an unread body. Cleanup may fail even when all headers
// arrived successfully. Keep the status, session updates and original delay.
for (const status of [401, 429]) for (const fault of ['none', 'getter', 'throw', 'reject', 'storage', 'both']) {
  test('RF2a unread HTTP response ' + status + ' ' + fault, async t => {
    let now = Date.UTC(2026, 0, 1), releases = 0, stamps = 0;
    t.mock.method(Date, 'now', () => now);
    const headers = new Headers({ 'retry-after': new Date(now + 9000).toUTCString(), 'set-cookie': 'item=1; Path=/' });
    const limits = [], updates = [];
    const backend = new ImpitBackend(validateConfig(source({ respect_robots_txt: false })), undefined, undefined, {
      get: () => 0, limited: delay => limits.push(delay),
      set: () => { if (++stamps === 2 && fault === 'both') throw storage('journal'); },
    }, undefined, code => updates.push(code));
    t.after(() => backend.close());
    const cancel = () => {
      releases++;
      now += 4000;
      if (fault === 'none') return Promise.resolve();
      if (fault === 'storage' || fault === 'both') return Promise.reject(storage('release'));
      if (fault === 'reject') return Promise.reject(new Error('private detail'));
      throw new Error('private detail');
    };
    backend.client = { fetch: async () => ({
      status, headers, get body() { if (fault === 'getter') cancel(); return { cancel }; },
    }) };
    const work = backend.fetch(url, new AbortController().signal);
    if (fault === 'storage' || fault === 'both') {
      await assert.rejects(work, { code: 'STORAGE_ERROR', stage: fault === 'both' ? 'journal' : 'release' });
    } else {
      const page = await work;
      assert.deepEqual(page, { status, url, retry_after: headers.get('retry-after'), media_type: '', text: '' });
      const error = statusError(page);
      assert.equal(error.code, status === 429 ? 'RATE_LIMITED' : 'AUTH_REQUIRED');
      assert.equal(error.retry_after_ms, status === 429 ? 9000 : null);
      if (fault !== 'none') {
        assert.deepEqual(error.cause.errors.map(e => e.code), [error.code, 'INTERNAL_ERROR']);
        assert.doesNotMatch(JSON.stringify([page, error, error.cause.errors]), /private detail/);
      }
    }
    assert.equal(releases, 1);
    assert.deepEqual(limits, status === 429 ? [9000] : []);
    assert.deepEqual(updates, fault === 'both' ? [] : [status]);
    assert.equal(await backend.cookieJar.getCookieString(url), fault === 'both' ? '' : 'item=1');
    assert.equal(backend.operations.size, 0);
  });
}

for (const path of ['gate', 'proxy']) for (const status of [401, 429]) for (const fault of ['ordinary', 'storage']) {
  test('RF2a late robots ' + status + ' with failed cancellation ' + path + ' ' + fault, { timeout: 5000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), limits = [];
    const config = validateConfig(source({
      mode: 'browser', respect_robots_txt: true, session_ref: 'fixture', session_clear_on_auth_failure: true,
    }));
    const policy = new ImpitBackend(config, undefined, undefined, {
      get: () => 0, set: () => {}, limited: delay => limits.push(delay),
    });
    t.after(() => policy.close());
    let cancellations = 0, result;
    policy.client = { fetch: async () => {
      entered.resolve();
      await release.promise;
      return { status, headers: new Headers({ 'retry-after': '0' }), body: { cancel: async () => {
        cancellations++;
        throw fault === 'storage' ? storage('release') : new Error('private detail');
      } } };
    } };
    const f = fixturePage(t, {
      ensureRobots: (target, ...signals) => target.href === url ? undefined : policy.ensureRobots(target, ...signals),
    }, config);
    const invalidate = t.mock.method(f.generation.session, 'invalidate');
    f.generation.session.save = async () => {
      const sent = path === 'gate'
        ? f.generation.gate.authorize({ url: 'https://127.0.0.1/image', method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0 })
        : f.generation.proxy.authorize(new URL('http://127.0.0.1/image'), {});
      const done = sent.catch(error => { result = error; });
      await Promise.race([entered.promise, done]);
    };
    const close = f.page.close;
    f.page.close = async () => { await close(); release.resolve(); };
    const expected = fault === 'storage' ? { code: 'STORAGE_ERROR', stage: 'release' }
      : status === 401 ? { code: 'AUTH_REQUIRED', stage: 'http' } : { code: 'RATE_LIMITED', retry_after_ms: 0 };
    await assert.rejects(f.fetch(), expected);
    assert.equal(result.code, expected.code);
    assert.equal(cancellations, 1);
    assert.equal(invalidate.mock.callCount(), 0);
    assert.deepEqual(limits, status === 429 ? [0] : []);
    assert.deepEqual(f.writes, []);
    assert.equal(policy.operations.size, 0);
    f.cleaned();
  });
}

// Both checks were sent before the page closed. A late result on one
// transport must not cancel the other's response or hide its longer cooldown.
for (const first of ['gate', 'proxy']) for (const status of [401, 429]) for (const write of [false, true]) {
  test('RF2a concurrent robots on close ' + first + ' ' + status + ' write=' + write, { timeout: 5000 }, async t => {
    const config = validateConfig(source({
      mode: 'browser', respect_robots_txt: true, session_ref: 'fixture', session_clear_on_auth_failure: true,
    }));
    const limits = [], pending = new Map(), ready = Promise.withResolvers();
    const policy = new ImpitBackend(config, undefined, undefined, {
      get: () => 0, set: () => {}, limited: delay => {
        limits.push(delay);
        if (write && delay === 9000) throw storage('second');
      },
    });
    t.after(() => policy.close());
    policy.client = { fetch: async address => {
      const reply = Promise.withResolvers();
      pending.set(new URL(address).protocol === 'https:' ? 'gate' : 'proxy', reply);
      if (pending.size === 2) ready.resolve();
      return reply.promise;
    } };
    const f = fixturePage(t, {
      ensureRobots: (target, ...signals) => target.href === url ? undefined : policy.ensureRobots(target, ...signals),
    }, config);
    const invalidate = t.mock.method(f.generation.session, 'invalidate');
    let gate, proxy;
    f.generation.session.save = async () => {
      gate = f.generation.gate.authorize({
        url: 'https://127.0.0.1/image', method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0,
      }).catch(error => error.code);
      proxy = f.generation.proxy.authorize(new URL('http://127.0.0.1/image'), {}).catch(error => error.code);
      await ready.promise;
    };
    const close = f.page.close;
    f.page.close = async () => {
      await close();
      pending.get(first).resolve(new Response('', { status, headers: { 'retry-after': '2' } }));
      await (first === 'gate' ? gate : proxy);
      pending.get(first === 'gate' ? 'proxy' : 'gate').resolve(new Response('', { status: 429, headers: { 'retry-after': '9' } }));
    };
    await assert.rejects(f.fetch(), write ? { code: 'STORAGE_ERROR', stage: 'second' }
      : { code: 'RATE_LIMITED', retry_after_ms: status === 429 ? 2000 : 9000 });
    assert.equal(await (first === 'gate' ? gate : proxy), status === 401 ? 'AUTH_REQUIRED' : 'RATE_LIMITED');
    assert.equal(await (first === 'gate' ? proxy : gate), write ? 'STORAGE_ERROR' : 'RATE_LIMITED');
    assert.deepEqual(limits, status === 429 ? [2000, 9000] : [9000]);
    assert.equal(invalidate.mock.callCount(), 0);
    assert.deepEqual(f.writes, []);
    assert.equal(policy.operations.size, 0);
    f.cleaned();
  });
}

// Hold the first or second hop of an anonymous robots lookup. Releasing a
// page must stop its pending sends without discarding an outstanding response.
for (const path of ['gate', 'proxy']) for (const cut of ['first wait', 'redirect wait', 'redirect response', 'sent', 'write']) {
  test('RF2a robots page release ' + path + ' ' + cut, { timeout: 5000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const config = validateConfig(source({ mode: 'browser', respect_robots_txt: true, limits: { min_interval_ms: 1000 } }));
    const requests = [], deadlines = [];
    let stamps = 0, waiting, result, retry = false;
    const waitAt = cut === 'first wait' ? 0 : cut === 'redirect wait' ? 2 : -1;
    const policy = new ImpitBackend(config, undefined, undefined, {
      get: () => !waiting && stamps === waitAt ? Date.now() : 0,
      set: () => { stamps++; },
      wait: async (_, signal) => { waiting = signal; entered.resolve(); await release.promise; },
      limited: delay => { deadlines.push(delay); if (cut === 'write') throw storage('cooldown'); },
    });
    t.after(() => policy.close());
    policy.client = { fetch: async address => {
      requests.push(new URL(address).pathname);
      if (retry) return new Response('User-agent: *\nDisallow: /image\n');
      if (requests.length === 1) {
        if (cut === 'redirect response') { entered.resolve(); await release.promise; }
        return new Response('', { status: 307, headers: { location: '/rules' } });
      }
      entered.resolve();
      await release.promise;
      return new Response('', { status: 429, headers: { 'retry-after': '3' } });
    } };
    const asset = new URL('https://127.0.0.1/image');
    const f = fixturePage(t, {
      ensureRobots: (target, ...signals) => target.href === url ? undefined : policy.ensureRobots(target, ...signals),
    }, config);
    f.generation.session.save = async () => {
      const work = path === 'gate'
        ? f.generation.gate.authorize({ url: asset.href, method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0 })
        : f.generation.proxy.authorize(asset, {});
      const done = work.catch(error => { result = error; });
      await Promise.race([entered.promise, done]);
    };
    const close = f.page.close;
    f.page.close = async () => { await close(); release.resolve(); };
    const sent = cut === 'sent' || cut === 'write';
    if (cut === 'write') await assert.rejects(f.fetch(), { code: 'STORAGE_ERROR', stage: 'cooldown' });
    else if (sent) await assert.rejects(f.fetch(), { code: 'RATE_LIMITED', retry_after_ms: 3000 });
    else assert.equal((await f.fetch()).status, 200);
    assert.equal(result.code, cut === 'write' ? 'STORAGE_ERROR' : sent ? 'RATE_LIMITED' : 'POLICY_DENIED');
    assert.deepEqual(requests, sent ? ['/robots.txt', '/rules'] : waitAt === 0 ? [] : ['/robots.txt']);
    assert.equal(policy.network_requests, requests.length);
    assert.equal(stamps, requests.length * 2 - Number(cut === 'write'));
    if (waitAt >= 0) assert.equal(waiting.aborted, true);
    assert.deepEqual(deadlines, sent ? [3000] : []);
    assert.equal(policy.operations.size, 0);
    f.cleaned();

    // An incomplete policy is never cached as permission for the next page.
    retry = true;
    const before = requests.length;
    await assert.rejects(policy.ensureRobots(asset, new AbortController().signal), { code: 'POLICY_DENIED', stage: 'robots' });
    assert.deepEqual(requests.slice(before), ['/robots.txt']);
  });
}

for (const cut of ['queued', 'pacing', 'paced', 'commit']) test('RF2a robots stopped when ' + cut, async t => {
  const stop = new AbortController(), calls = [];
  const close = () => stop.abort(new CollectorError('POLICY_DENIED', 'scope', 'Page closed.'));
  const config = validateConfig(source({ respect_robots_txt: true }));
  const policy = new ImpitBackend(config, undefined, check => {
    calls.push('admit'); check(); calls.push('commit'); close(); check();
  }, {
    get: () => { calls.push('read'); return 0; },
    set: () => { calls.push('pace'); if (cut === 'paced') close(); },
  });
  t.after(() => policy.close());
  const pace = policy.pace.bind(policy);
  policy.pace = (...args) => { calls.push('start'); return pace(...args); };
  policy.client = { fetch: async () => { calls.push('send'); return new Response(''); } };
  const work = policy.ensureRobots(new URL(url), new AbortController().signal, stop.signal);
  if (cut === 'queued') close();
  // Let the first hop queue pace(), then close before its worker starts.
  if (cut === 'pacing') queueMicrotask(close);
  await assert.rejects(work, { code: 'POLICY_DENIED', stage: 'scope' });
  const expected = ['start', 'read', 'pace', 'admit', 'commit'];
  assert.deepEqual(calls, expected.slice(0, { queued: 0, pacing: 1, paced: 3, commit: 5 }[cut]));
  assert.equal(policy.network_requests, 0);
});
