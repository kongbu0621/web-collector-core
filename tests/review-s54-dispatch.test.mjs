import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CookieJar } from 'tough-cookie';
import { collectMany, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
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
      calls.push({ path: new URL(url).pathname, at: performance.now(), cookie: options.headers.cookie });
      return fetch(url, options);
    };
  });
  async function run(count = 2, delay = interval, options = {}) {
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
      assert.equal(end.counts.attempts, 1);
      assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    }
    assert.deepEqual(calls.map(x => x.path), hits.map(x => x.path));
    return ends;
  }
  return { run, hits, calls, data_dir };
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
    if (cut === 'journal') {
      const { networkRequest } = RunStore.prototype;
      t.mock.method(RunStore.prototype, 'networkRequest', function () {
        networkRequest.call(this);
        if (!calls.length) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, interval + 50);
      });
    } else stallCookies(t, gate, count - 1);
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
