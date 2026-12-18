import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { CookieJar } from 'tough-cookie';
import { collect, collectMany, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { HttpExchange } from '../dist/backends/http-exchange.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const interval = 350;
const ok = res => res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>OK</h1>');

async function setup(t, respond) {
  const data_dir = await mkdtemp(join(tmpdir(), 'batch-dispatch-'));
  const hits = [], calls = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, at: performance.now() });
    respond(res, hits.length);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { start } = ImpitBackend.prototype;
  t.mock.method(ImpitBackend.prototype, 'start', async function () {
    await start.call(this);
    const fetch = this.client.fetch.bind(this.client);
    this.client.fetch = (url, options) => {
      calls.push({ path: new URL(url).pathname, at: performance.now(), wall: Date.now(), cookie: options.headers.cookie });
      return fetch(url, options);
    };
  });
  async function run(count = 2, delay = interval, options = {}) {
    const pausedAtStart = options.pause_signal?.aborted;
    const jobs = Array.from({ length: count }, (_, i) => {
      const source_id = 'job-' + i;
      return {
        source: source({ source_id, respect_robots_txt: false, limits: {
          min_interval_ms: i === 0 ? delay : 0, run_timeout_ms: 18000, http_timeout_ms: 5000,
        } }),
        request: { schema_version: '4', source_id, seed_urls: [origin + '/' + source_id] },
      };
    });
    const events = await Array.fromAsync(collectMany(jobs, { data_dir, signal: t.signal,
      limits: { concurrency: count, per_origin_concurrency: count, max_total_attempts: count }, ...options }));
    const ends = events.filter(x => ['run_finished', 'run_paused'].includes(x.event.type)).map(x => x.event.data);
    assert.equal(ends.length, count);
    for (const end of ends) {
      assert.equal(end.counts.attempts, pausedAtStart ? 0 : 1);
      assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    }
    assert.deepEqual(calls.map(x => x.path), hits.map(x => x.path));
    return ends;
  }
  return { run, hits, calls, data_dir, origin };
}

function slowCommit(t, delay, index = 1) {
  const { networkRequest } = RunStore.prototype;
  const commit = {};
  t.mock.method(RunStore.prototype, 'networkRequest', function () {
    networkRequest.call(this);
    if (--index !== 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    commit.id = this.run_id;
    commit.at = Date.now();
  });
  return commit;
}

// Let the peer reach the server while the first source is preparing its
// headers. The order in which the two crawlers happen to start is immaterial.
function stallCookies(t, gate, count = 1) {
  const { getCookieString } = CookieJar.prototype;
  const held = new Set();
  t.mock.method(CookieJar.prototype, 'getCookieString', async function (url, ...args) {
    if (held.size < count && !held.has(url)) {
      held.add(url);
      await gate.promise;
      return 'old=1';
    }
    return getCookieString.call(this, url, ...args);
  });
  return held;
}

for (const cut of ['cookies', 'journal', 'two waiters']) {
  test('S5.4 same-origin starts stay spaced across ' + cut, { timeout: 20000 }, async t => {
    const count = cut === 'two waiters' ? 3 : 2;
    const gate = Promise.withResolvers(), responses = [];
    const { run, calls, hits } = await setup(t, (res, n) => {
      responses.push(res);
      gate.resolve();
      // Withhold every response header so it cannot mask a premature start.
      if (n === count) responses.forEach(ok);
    });
    if (cut === 'journal') slowCommit(t, interval + 50);
    else stallCookies(t, gate, count - 1);
    const ends = await run(count);
    assert.ok(ends.every(x => x.status === 'success' && x.counts.network_requests === 1));
    assert.equal(calls.length, count);
    for (const [name, list] of Object.entries({ calls, hits })) {
      const gaps = list.slice(1).map((item, i) => Math.round(item.at - list[i].at));
      t.diagnostic(name + ' gaps in ms ' + gaps.join(', '));
    }
    for (let i = 1; i < count; i++) assert.ok(calls[i].at - calls[i-1].at >= interval - 2, 'early dispatch');
    assert.ok(calls.every(x => !x.cookie), 're-read cookies after waiting');
  });
}

test('S5.4 429 during a second spacing check pauses an unsent peer', { timeout: 20000 }, async t => {
  const gate = Promise.withResolvers();
  const { run, calls, data_dir } = await setup(t, (res, n) => {
    gate.resolve();
    if (n === 1) res.writeHead(429, { 'retry-after': '120' }).end();
    else ok(res);
  });
  stallCookies(t, gate);
  const ends = await run(2, 700);
  assert.equal(calls.length, 1);
  assert.deepEqual(ends.map(x => x.counts.network_requests).sort(), [0, 1]);
  assert.equal(ends[0].not_before, ends[1].not_before);
  assert.ok(Date.parse(ends[0].not_before) > Date.now());
  for (const end of ends) {
    const again = (await Array.fromAsync(resume(end.run_id, { data_dir }))).at(-1);
    assert.equal(again.type, 'run_paused');
    assert.equal(again.data.not_before, end.not_before);
  }
  assert.equal(calls.length, 1);
});

for (const action of ['pause', 'cancel']) {
  test('S5.4 ' + action + ' while rechecking the interval leaves the peer unsent', { timeout: 20000 }, async t => {
    const gate = Promise.withResolvers(), stop = new AbortController();
    const { run, calls, data_dir } = await setup(t, res => { gate.resolve(); ok(res); });
    const held = stallCookies(t, gate);
    const { pace } = ImpitBackend.prototype;
    let stopped = false;
    t.mock.method(ImpitBackend.prototype, 'pace', function (url, ...rest) {
      const pacing = pace.call(this, url, ...rest);
      if (held.has(url.href) && !stopped) {
        stopped = true;
        setImmediate(() => stop.abort());
      }
      return pacing;
    });
    const ends = await run(2, 800, action === 'pause' ? { pause_signal: stop.signal } : { signal: stop.signal });
    assert.equal(calls.length, 1);
    const peer = ends.find(x => x.counts.network_requests === 0);
    assert.equal(peer.stop_reason, action === 'pause' ? 'caller_paused' : 'caller_cancelled');
    if (action === 'pause') {
      const again = (await Array.fromAsync(resume(peer.run_id, { data_dir }))).at(-1).data;
      assert.equal(again.status, 'success');
      assert.equal(again.counts.attempts, 2);
      assert.equal(again.counts.network_requests, 1);
      assert.deepEqual(await readRun(peer.run_id, { data_dir }), again);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0].path, calls[1].path);
    }
  });
}

// A response normally refreshes the timestamp. Pause while the server still
// owns the request and inspect the durable timestamp before any header arrives.
for (const start of ['batch', 'resume']) {
  test('S5.4 pause before headers during ' + start + ' preserves spacing on resume', { timeout: 20000 }, async t => {
    const pause = new AbortController(), delay = 950;
    const first = slowCommit(t, delay + 50);
    let stamp;
    const { run, calls, hits, data_dir, origin } = await setup(t, (res, n) => {
      if (n > 1) return ok(res);
      const db = new DatabaseSync(join(data_dir, 'runs', first.id, 'run.sqlite'), { readOnly: true });
      try { stamp = Number(db.prepare('SELECT value FROM meta WHERE key=?').get('pace:' + origin)?.value); }
      finally { db.close(); }
      pause.abort();
    });
    const [initial] = await run(1, delay, { pause_signal: start === 'batch' ? pause.signal : AbortSignal.abort() });
    const end = start === 'batch' ? initial :
      (await Array.fromAsync(resume(initial.run_id, { data_dir, pause_signal: pause.signal }))).at(-1).data;
    assert.equal(end.stop_reason, 'caller_paused');
    assert.equal(end.counts.network_requests, 1);
    assert.equal(end.counts.attempts, 1);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    const result = (await Array.fromAsync(resume(end.run_id, { data_dir }))).at(-1).data;
    assert.equal(result.status, 'success');
    assert.equal(result.counts.network_requests, 2);
    assert.equal(result.counts.attempts, 2);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), result);
    assert.deepEqual(calls.map(x => x.path), ['/job-0', '/job-0']);
    assert.deepEqual(hits.map(x => x.path), calls.map(x => x.path));
    const gap = calls[1].at - calls[0].at;
    t.diagnostic('client gap ' + Math.round(gap) + ' ms, journal relative to counter commit ' + (stamp - first.at) + ' ms');
    assert.ok(stamp >= first.at && stamp <= calls[0].wall, 'missing or stale dispatch time');
    assert.ok(gap >= delay - 2, 'early dispatch on resume');
  });
}

// The corrective write is after fetch() has returned its promise. A storage
// fault must still join that promise, process headers, and release the body.
for (const status of [200, 429, 'pause before headers']) {
  test('S5.4 dispatch write failure joins HTTP ' + status, { timeout: 15000 }, async t => {
    const pause = new AbortController();
    const first = slowCommit(t, 25);
    const { run, calls, hits, data_dir } = await setup(t, (res, n) => {
      if (n === 1 && status === 'pause before headers') return pause.abort();
      if (status === 429) res.writeHead(status, { 'retry-after': '120' }).end();
      else ok(res);
    });
    const { setPace } = RunStore.prototype;
    const read = t.mock.method(HttpExchange.prototype, 'read');
    let failed = false, headers = false;
    t.mock.method(RunStore.prototype, 'setPace', function (...args) {
      if (calls.length && !hits.length && !failed) {
        failed = true;
        throw new CollectorError('STORAGE_ERROR', 'pace', 'Dispatch write failed.');
      }
      if (hits.length) headers = true;
      return setPace.apply(this, args);
    });
    await assert.rejects(run(1, interval, { pause_signal: pause.signal }), { code: 'STORAGE_ERROR', stage: 'pace' });
    assert.ok(failed);
    assert.equal(headers, status !== 'pause before headers');
    assert.equal(read.mock.callCount(), 0);
    assert.equal(calls.length, 1);
    assert.equal(hits.length, 1);
    const state = await readRun(first.id, { data_dir });
    assert.equal(state.counts.network_requests, 1);
    assert.equal(state.resumable, true);
    const next = (await Array.fromAsync(resume(first.id, { data_dir }))).at(-1).data;
    assert.equal(next.status, status === 429 ? null : 'success');
    if (status === 429) {
      assert.equal(next.lifecycle_state, 'paused');
      assert.equal(next.stop_reason, 'rate_limited');
      assert.ok(Date.parse(next.not_before) > Date.now());
    }
    assert.equal(calls.length, status === 429 ? 1 : 2);
    assert.equal(next.counts.network_requests, calls.length);
  });
}

test('S5.4 robots delay alone spaces a headerless network retry', { timeout: 20000 }, async t => {
  // The first counter commit is for robots.txt. Stall only the first page.
  slowCommit(t, 1050, 2);
  const { calls, hits, data_dir, origin } = await setup(t, (res, n) => {
    if (n === 1) return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nCrawl-delay: 1\n');
    if (n === 2) return res.destroy();
    ok(res);
  });
  const config = source({ respect_robots_txt: true, limits: {
    min_interval_ms: 0, retry_transient_errors: true, retry_base_ms: 1, max_attempts_per_request: 2,
    http_timeout_ms: 5000, run_timeout_ms: 18000,
  } });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [origin + '/page'] };
  const events = await Array.fromAsync(collect(request, { data_dir, source: config, signal: t.signal }));
  const end = events.at(-1).data;
  assert.equal(events.find(e => e.type === 'attempt_result').data.error.code, 'NETWORK_ERROR');
  assert.equal(end.status, 'success');
  assert.equal(end.counts.attempts, 2);
  assert.equal(end.counts.network_requests, 3);
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
  assert.deepEqual(hits.map(x => x.path), ['/robots.txt', '/page', '/page']);
  assert.deepEqual(calls.map(x => x.path), hits.map(x => x.path));
  const gap = calls[2].at - calls[1].at;
  t.diagnostic('robots retry gap ' + Math.round(gap) + ' ms');
  assert.ok(gap >= 998, 'retry violated Crawl-delay');
});
