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
import { collect, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { HttpExchange } from '../dist/backends/http-exchange.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { SessionStore } from '../dist/storage/session-store.js';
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

async function responses(t) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(requests.length === 1 ? 401 : 200, { 'content-type': 'text/html' });
    res.end('<h1>Fixture</h1>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { requests, url: 'http://127.0.0.1:' + server.address().port + '/page' };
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
