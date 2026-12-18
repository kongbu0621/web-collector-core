import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BasicCrawler } from '@crawlee/basic';
import { RequestQueue } from '@crawlee/core';
import { CookieJar } from 'tough-cookie';
import { collect, CollectorError, exportRun, readRun, resume, validateConfig } from '../dist/index.js';
import { HttpExchange } from '../dist/backends/http-exchange.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, url, extra = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf2-start-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 60000 }, ...extra });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [url] };
  return { data_dir, start: options => collect(request, { data_dir, source: config, ...options }) };
}

const stages = ['open', 'restore', 'http', 'policy', 'queue'];
for (const stage of stages) for (const stop of ['pause', 'cancel', 'deadline']) {
  test('RF2a startup stops after ' + stage + ' on ' + stop, async t => {
    const site = await fixture();
    t.after(() => site.close());
    const { start, data_dir } = await setup(t, site.base + '/ok');
    const control = new AbortController(), calls = [];
    // Advance just the monotonic clock before startup continues in the same
    // microtask queue. The deadline timer has not had a chance to run.
    const now = performance.now.bind(performance);
    let offset = 0;
    t.mock.method(performance, 'now', () => now() + offset);
    for (const [target, method, name] of [
      [SessionStore.prototype, 'open', 'open'],
      [SessionStore.prototype, 'restoreHttpCookies', 'restore'],
      [ImpitBackend.prototype, 'start', 'http'],
      [RequestQueue, 'open', 'queue'],
    ]) {
      const original = target[method];
      t.mock.method(target, method, async function (...args) {
        const step = name === 'http' && calls.includes('http') ? 'policy' : name;
        calls.push(step);
        const value = await original.apply(this, args);
        if (stage === step) {
          if (stop === 'deadline') offset = 60000;
          else control.abort();
        }
        return value;
      });
    }
    const sessions = t.mock.method(SessionStore.prototype, 'close');
    const clients = t.mock.method(ImpitBackend.prototype, 'close');
    const destroyed = t.mock.method(BasicCrawler.prototype, 'destroy');
    const rows = await Array.fromAsync(start({ [stop === 'pause' ? 'pause_signal' : 'signal']: control.signal }));
    const end = rows.at(-1).data;
    assert.deepEqual(calls, stages.slice(0, stages.indexOf(stage) + 1));
    assert.equal(sessions.mock.callCount(), 1);
    assert.equal(clients.mock.callCount(), calls.includes('http') ? 2 : 1);
    assert.equal(destroyed.mock.callCount(), 0);
    t.mock.restoreAll();
    assert.equal(site.hits.length, 0);
    assert.equal(end.counts.attempts, 0);
    assert.equal(end.counts.pending_pages, 1);
    assert.equal(end.stop_reason, { pause: 'caller_paused', cancel: 'caller_cancelled', deadline: 'run_timeout' }[stop]);
    assert.equal(end.resumable, stop === 'pause');
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    if (end.resumable) {
      assert.equal((await Array.fromAsync(resume(end.run_id, { data_dir }))).at(-1).data.status, 'success');
      assert.equal(site.hits.length, 1);
    }
  });
}

async function responses(t, status = 401) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (status === 429 && requests.length === 1) res.setHeader('retry-after', '120');
    res.writeHead(requests.length === 1 ? status : 200, { 'content-type': 'text/html' });
    res.end('<h1>Fixture</h1>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { requests, url: 'http://127.0.0.1:' + server.address().port + '/page' };
}

// Stop after the server has replied, on either side of the exchange accepting
// ownership. A stopped attempt can still have a binding cooldown or logout.
for (const status of [401, 429]) for (const cut of ['arrival', 'handoff']) for (const stop of ['pause', 'cancel']) {
  test('RF2a HTTP ' + status + ' ' + stop + ' at ' + cut, async t => {
    const { url, requests } = await responses(t, status);
    const { start, data_dir } = await setup(t, url, {
      session_ref: 'fixture', session_clear_on_auth_failure: true,
    });
    const control = new AbortController(), receive = HttpExchange.prototype.receive;
    const invalidate = t.mock.method(SessionStore.prototype, 'invalidate');
    t.mock.method(HttpExchange.prototype, 'receive', async function (factory) {
      const response = await receive.call(this, async signal => {
        const reply = await factory(signal);
        if (cut === 'arrival') control.abort();
        return reply;
      });
      if (cut === 'handoff') control.abort();
      return response;
    });
    const rows = await Array.fromAsync(start({ [stop === 'pause' ? 'pause_signal' : 'signal']: control.signal }));
    const end = rows.at(-1).data;
    assert.equal(invalidate.mock.callCount(), status === 401 ? 1 : 0);
    t.mock.restoreAll();
    assert.equal(end.stop_reason, stop === 'pause' ? 'caller_paused' : 'caller_cancelled');
    assert.equal(end.counts.attempts, 1);
    assert.equal(end.counts.records, 0);
    assert.equal(Boolean(end.not_before), status === 429);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    if (stop === 'pause') {
      const next = (await Array.fromAsync(resume(end.run_id, { data_dir }))).at(-1).data;
      if (status === 401) assert.equal(next.status, 'success');
      else {
        assert.equal(next.stop_reason, 'rate_limited');
        assert.equal(next.not_before, end.not_before);
      }
    }
    assert.equal(requests.length, stop === 'pause' && status === 401 ? 2 : 1);
  });
}

for (const stop of ['pause', 'cancel']) for (const [target, method] of [
  [HttpExchange.prototype, 'close'], [SessionStore.prototype, 'invalidate'],
  [CookieJar.prototype, 'removeAllCookies'], [SessionStore.prototype, 'saveHttpCookies'],
]) {
  test('RF2a HTTP 401 ' + stop + ' during ' + method, async t => {
    const { url, requests } = await responses(t);
    const { start, data_dir } = await setup(t, url, {
      session_ref: 'fixture', session_clear_on_auth_failure: method !== 'saveHttpCookies',
    });
    const control = new AbortController(), original = target[method];
    t.mock.method(target, method, async function (...args) {
      const result = await original.apply(this, args);
      if (requests.length) control.abort();
      return result;
    });
    const rows = await Array.fromAsync(start({ [stop === 'pause' ? 'pause_signal' : 'signal']: control.signal }));
    t.mock.restoreAll();
    const end = rows.at(-1).data;
    assert.deepEqual(rows.filter(e => e.type === 'attempt_result').map(e => e.data.error?.code),
      [stop === 'pause' ? 'PAUSED' : 'CANCELLED']);
    assert.equal(end.stop_reason, stop === 'pause' ? 'caller_paused' : 'caller_cancelled');
    assert.equal(end.resumable, stop === 'pause');
    assert.equal(end.counts.attempts, 1);
    assert.equal(end.counts.pending_pages, 1);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    assert.deepEqual(requests, ['/page']);
    if (stop === 'pause') {
      const last = (await Array.fromAsync(resume(end.run_id, { data_dir }))).at(-1).data;
      assert.equal(last.status, 'success');
      assert.equal(last.counts.attempts, 2);
      assert.equal(last.counts.records, 1);
      assert.deepEqual(requests, ['/page', '/page']);
    }
  });
}

// Interrupt the writer on either side of the authoritative transaction.
for (const status of [200, 401, 429]) for (const before of [true, false]) {
  test('RF2a pause ' + (before ? 'before' : 'after') + ' attempt commit for ' + status, async t => {
    const { url, requests } = await responses(t, status);
    const { start, data_dir } = await setup(t, url);
    const control = new AbortController(), append = RunStore.prototype.appendEvent;
    t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      if (event.type !== 'attempt_result' || control.signal.aborted) return append.call(this, event, ...args);
      if (before) control.abort();
      const result = await append.call(this, event, ...args);
      if (!before) control.abort();
      return result;
    });
    const rows = await Array.fromAsync(start({ pause_signal: control.signal }));
    t.mock.restoreAll();
    const end = rows.at(-1).data;
    const original = { 200: undefined, 401: 'AUTH_REQUIRED', 429: 'RATE_LIMITED' }[status];
    assert.deepEqual(rows.filter(e => e.type === 'attempt_result').map(e => e.data.error?.code), [before ? 'PAUSED' : original]);
    assert.equal(end.stop_reason, 'caller_paused');
    assert.equal(end.counts.attempts, 1);
    assert.equal(end.counts.records, !before && status === 200 ? 1 : 0);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    const next = (await Array.fromAsync(resume(end.run_id, { data_dir }))).at(-1).data;
    if (status === 429) {
      assert.ok(end.not_before);
      assert.equal(next.not_before, end.not_before);
      assert.equal(next.stop_reason, 'rate_limited');
    } else assert.equal(next.status, !before && status === 401 ? 'failed' : 'success');
    assert.equal(requests.length, before && status !== 429 ? 2 : 1);
  });
}

// A target 401 can require invalidation before fetch returns a page. Fail
// the response-side pacing write, then inspect the next request on resume.
for (const clear of [true, false]) {
  test('RF2a HTTP 401 pacing failure on resume with clear=' + clear, async t => {
    const site = await fixture();
    t.after(() => site.close());
    const { data_dir, start } = await setup(t, site.base + '/status/401', {
      session_ref: 'fixture', session_clear_on_auth_failure: clear,
    });
    const seed = await Array.fromAsync(collect({
      schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/set-session'],
    }, { data_dir, source: source({ session_ref: 'fixture', respect_robots_txt: false }) }));
    assert.equal(seed.at(-1).data.status, 'success');
    const setPace = RunStore.prototype.setPace;
    const write = t.mock.method(RunStore.prototype, 'setPace', function (...args) {
      if (site.hits.at(-1).url === '/status/401') throw new CollectorError('STORAGE_ERROR', 'pace', 'Write failed.');
      return setPace.apply(this, args);
    });
    const events = [];
    await assert.rejects(async () => {
      for await (const event of start()) events.push(event);
    }, { code: 'STORAGE_ERROR', stage: 'pace' });
    write.mock.restore();
    assert.equal(events.at(-1).type, 'attempt_started');
    assert.ok(site.hits.at(-1).headers.cookie);
    const id = events[0].run_id;
    assert.equal((await readRun(id, { data_dir })).resumable, true);
    const retried = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(retried.find(event => event.type === 'page_result').data.error.code, 'AUTH_REQUIRED');
    assert.equal(Boolean(site.hits.at(-1).headers.cookie), !clear);
  });
}

for (const [status, cut, expected] of [
  [401, 'pace', [401]], [401, 'headers', [401]], [401, 'cookies', [401]], [401, 'normal', [401]],
  [401, 'robots', []], [401, 'disabled', []], [403, 'pace', []], [429, 'pace', []],
]) {
  test('RF2a HTTP session notification ' + status + ' ' + cut, async t => {
    const url = 'http://127.0.0.1/page', updates = [];
    const failure = () => { throw new CollectorError('STORAGE_ERROR', cut, 'Write failed.'); };
    const config = validateConfig(source({
      session_ref: 'fixture', session_clear_on_auth_failure: cut !== 'disabled', respect_robots_txt: cut === 'robots',
    }));
    let writes = 0, releases = 0;
    const backend = new ImpitBackend(config, undefined, undefined, {
      get: () => 0, set: () => { if (++writes === 2 && !['normal', 'cookies'].includes(cut)) failure(); },
    }, undefined, code => updates.push(code));
    t.after(() => backend.close());
    backend.client = { fetch: async () => ({
      status, headers: {
        get: () => cut === 'headers' ? failure() : null,
        getSetCookie: () => cut === 'cookies' ? failure() : ['item=1; Path=/'],
      },
      body: { cancel: async () => { releases++; } },
    }) };
    const work = backend.fetch(url, new AbortController().signal);
    if (cut === 'normal') assert.equal((await work).status, status);
    else await assert.rejects(work, { code: 'STORAGE_ERROR', stage: cut });
    assert.deepEqual(updates, expected);
    assert.equal(releases, 1);
    assert.equal(backend.operations.size, 0);
  });
}

for (const status of [200, 302, 401, 429]) for (const cut of ['pause', 'timeout', 'write']) {
  test('RF2a late HTTP headers ' + status + ' during ' + cut, { timeout: 5000 }, async t => {
    const url = 'http://127.0.0.1/page', control = new AbortController();
    const trace = [], config = validateConfig(source({
      respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: cut === 'timeout' ? 100 : 3000 },
    }));
    const jar = new CookieJar();
    await jar.setCookie('item=1; Path=/', url);
    const backend = new ImpitBackend(config, jar, undefined, {
      get: () => 0, set: () => {}, limited: delay => trace.push(delay),
    }, undefined, code => trace.push(code));
    t.after(() => backend.close());
    // The caller stops before the native fetch promise resolves. Wait for
    // the header write even when a concurrent body cancellation also fails.
    const setCookie = jar.setCookie.bind(jar);
    t.mock.method(jar, 'setCookie', async (...args) => {
      await new Promise(resolve => setImmediate(resolve));
      if (cut === 'write') throw new CollectorError('STORAGE_ERROR', 'cookie', 'Write failed.');
      return setCookie(...args);
    });
    backend.client = { fetch: async (_, { signal }) => {
      if (cut === 'timeout') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      else control.abort(new CollectorError('PAUSED', 'runtime', 'Paused.'));
      return {
        status, headers: new Headers({ 'set-cookie': 'item=; Max-Age=0; Path=/', 'retry-after': '9', location: '/next' }),
        body: { cancel: async () => {
          trace.push('cancel');
          if (cut === 'write') throw new CollectorError('STORAGE_ERROR', 'release', 'Release failed.');
        } },
      };
    } };
    const work = backend.fetch(url, control.signal);
    if (cut === 'write') await assert.rejects(work, { code: 'STORAGE_ERROR', stage: 'cookie' });
    else if (cut === 'timeout' && [401, 429].includes(status)) assert.equal((await work).status, status);
    else await assert.rejects(work, { code: cut === 'timeout' ? 'TIMEOUT' : 'PAUSED' });
    assert.equal(await jar.getCookieString(url), cut === 'write' ? 'item=1' : '');
    assert.equal(backend.network_requests, 1);
    assert.equal(backend.operations.size, 0);
    assert.deepEqual(trace, [...(status === 429 ? [9000] : []), 'cancel', ...(cut === 'write' ? [] : [status])]);
  });
}

for (const status of [401, 429]) {
  test('RF2a late robots headers ' + status + ' on pause', async t => {
    const control = new AbortController(), trace = [];
    const config = validateConfig(source({
      respect_robots_txt: true, session_ref: 'fixture', session_clear_on_auth_failure: true,
    }));
    const backend = new ImpitBackend(config, undefined, undefined, {
      get: () => 0, set: () => {}, limited: delay => trace.push(delay),
    }, undefined, code => trace.push(code));
    t.after(() => backend.close());
    backend.client = { fetch: async url => {
      trace.push(new URL(url).pathname);
      control.abort(new CollectorError('PAUSED', 'runtime', 'Paused.'));
      return {
        status, headers: new Headers({ 'set-cookie': 'item=1; Path=/', 'retry-after': '9' }),
        body: { cancel: async () => { trace.push('cancel'); } },
      };
    } };
    const url = 'http://127.0.0.1/page';
    await assert.rejects(backend.fetch(url, control.signal), { code: 'PAUSED' });
    assert.deepEqual(trace, ['/robots.txt', ...(status === 429 ? [9000] : []), 'cancel']);
    assert.equal(await backend.cookieJar.getCookieString(url), '');
  });
}

// The first response has headers, but closing the exchange can still fail.
// No record has been committed yet, so recovery must request the page again.
for (const stage of ['save', 'invalidate', 'clear', 'both']) {
  for (const stop of ['none', 'pause', 'cancel']) for (const fault of ['ordinary', 'storage']) {
    test('RF2a HTTP cleanup ' + stage + ' on ' + stop + ' with ' + fault, async t => {
      const { url, requests } = await responses(t);
      const { data_dir, start } = await setup(t, url, { session_ref: 'fixture', session_clear_on_auth_failure: stage !== 'save' });
      const control = new AbortController(), events = [], order = [];
      const storage = name => new CollectorError('STORAGE_ERROR', name, 'Write failed.');
      const close = HttpExchange.prototype.close;
      t.mock.method(HttpExchange.prototype, 'close', async function () {
        const report = await close.call(this);
        order.push('exchange');
        return [...report, { resource: 'response', error: storage('exchange') }];
      });
      for (const [target, method, name] of [
        [SessionStore.prototype, 'saveHttpCookies', 'save'],
        [SessionStore.prototype, 'invalidate', 'invalidate'],
        [CookieJar.prototype, 'removeAllCookies', 'clear'],
      ]) {
        const original = target[method];
        t.mock.method(target, method, async function (...args) {
          order.push(name);
          await original.apply(this, args);
          if (name === stage || stage === 'both') {
            if (stop !== 'none') control.abort();
            throw fault === 'storage' ? storage(name) : new Error('private release details');
          }
        });
      }
      const options = { [stop === 'pause' ? 'pause_signal' : 'signal']: control.signal };
      await assert.rejects(async () => {
        for await (const row of start(options)) events.push(row);
      }, error => {
        assert.equal(error.code, 'STORAGE_ERROR');
        assert.equal(error.stage, 'exchange');
        const later = stage === 'both' ? ['invalidate', 'clear'] : [stage];
        assert.deepEqual(error.cause.errors.map(e => e.stage), ['exchange', ...later.map(name => fault === 'storage' ? name : 'runtime')]);
        assert.doesNotMatch(JSON.stringify(error.toJSON()), /private release details/);
        return true;
      });
      t.mock.restoreAll();
      assert.deepEqual(order, stage === 'save' ? ['exchange', 'save'] : ['exchange', 'invalidate', 'clear']);
      assert.deepEqual(events.map(e => e.type), ['run_started', 'attempt_started']);
      const id = events[0].run_id, state = await readRun(id, { data_dir });
      assert.equal(state.lifecycle_state, 'running');
      assert.equal(state.resumable, true);
      assert.equal(state.counts.attempts, 1);
      assert.equal(state.counts.records, 0);
      assert.deepEqual(requests, ['/page']);
      const end = (await Array.fromAsync(resume(id, { data_dir }))).at(-1).data;
      assert.equal(end.status, 'success');
      assert.deepEqual(requests, ['/page', '/page']);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    });
  }
}
