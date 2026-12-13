import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImpitBackend } from '../dist/backends/impit.js';
import { collect, collectMany, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const drain = iterator => Array.fromAsync(iterator);
const config = (limits, extra) => source({ respect_robots_txt: false,
  limits: { min_interval_ms: 0, http_timeout_ms: 3000, run_timeout_ms: 15000, ...limits }, ...extra });
async function setup(t, handler) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-attempts-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  let site;
  if (handler) {
    const hits = [];
    const server = createServer((req, res) => { hits.push({ url: req.url, headers: req.headers }); handler(req, res); });
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    t.after(async () => { server.closeAllConnections(); await new Promise(ok => server.close(ok)); });
    site = { hits, base: 'http://127.0.0.1:' + server.address().port };
  } else {
    site = await fixture();
    t.after(() => site.close());
  }
  const request = (...paths) => ({ schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) });
  return { data_dir, request, hits: site.hits };
}
async function checkCap(data_dir, summary, pending) {
  assert.equal(summary.counts.failed_pages, 0);
  assert.equal(summary.counts.pending_pages, pending);
  assert.equal(summary.coverage, 'capped');
  assert.equal(summary.stop_reason, 'max_total_attempts');
  assert.equal(summary.resumable, false);
  assert.deepEqual(await readRun(summary.run_id, { data_dir }), summary);
  const report = await exportRun(summary.run_id, { data_dir, format: 'json' });
  assert.equal(report.records, summary.counts.records);
}
for (const action of ['complete', 'pause', 'retry', 'interrupted acknowledgement']) {
  test('source attempt cap after success preserves untouched work on ' + action, async t => {
    const { data_dir, request, hits } = await setup(t);
    const attempts = action === 'retry' ? 2 : 1;
    const src = config({ max_total_attempts: attempts, retry_transient_errors: true, retry_base_ms: 10 });
    const first = action === 'retry' ? '/retry-once' : '/ok';
    const pause = new AbortController(), events = [];
    const run = async () => {
      for await (const event of collect(request(first, '/ok?2'), { source: src, data_dir, pause_signal: pause.signal })) {
        events.push(event);
        if (action === 'pause' && event.type === 'record_committed') pause.abort();
      }
    };
    if (action === 'interrupted acknowledgement') {
      const append = RunStore.prototype.appendEvent;
      t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...rest) {
        if (event.type === 'page_result') throw new CollectorError('STORAGE_ERROR', 'fixture', 'interrupted');
        return append.call(this, event, ...rest);
      });
      await assert.rejects(run(), { code: 'STORAGE_ERROR' });
      t.mock.restoreAll();
    } else await run();
    if (action === 'pause') assert.equal(events.at(-1).type, 'run_paused');
    if (events.at(-1).type !== 'run_finished') events.push(...await drain(resume(events[0].run_id, { data_dir })));
    const s = events.at(-1).data;
    assert.equal(s.status, 'partial');
    assert.equal(s.counts.attempts, attempts);
    assert.deepEqual(hits.map(h => h.url), Array(attempts).fill(first));
    await checkCap(data_dir, s, 1);
    assert.deepEqual(s.errors, {});
    assert.equal(events.filter(e => e.type === 'page_result').length, 1);
  });
}

test('newly discovered work remains pending when the final permitted page succeeds', async t => {
  const { data_dir, request, hits } = await setup(t, (_, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>ok</h1><a href="/next">Next</a>'));
  const src = config({ max_total_attempts: 1 }, { discovery: { next_selector: 'a' } });
  const events = await drain(collect(request('/list'), { source: src, data_dir }));
  assert.equal(hits.length, 1);
  assert.equal(events.at(-1).data.discovery.enqueued, 1);
  await checkCap(data_dir, events.at(-1).data, 1);
});

for (const count of [1, 2, 3]) test('batch cap does not invent unsent page failures at limit ' + count, async t => {
  const { data_dir, request, hits } = await setup(t);
  const jobs = ['a', 'b'].map(source_id => ({
    source: config({}, { source_id }), request: { ...request('/ok?1', '/ok?2', '/ok?3'), source_id }
  }));
  const all = await drain(collectMany(jobs, { data_dir, limits: { concurrency: 1, max_total_attempts: count } }));
  const summaries = all.filter(e => e.event.type === 'run_finished').map(e => e.event.data);
  assert.equal(summaries.length, 2);
  assert.equal(hits.length, count);
  assert.equal(all.filter(e => e.event.type === 'page_result').length, count);
  for (const s of summaries) {
    assert.equal(s.counts.attempts, s.counts.succeeded_pages);
    if (s.counts.attempts === 3) assert.equal(s.status, 'success');
    else {
      await checkCap(data_dir, s, 3 - s.counts.attempts);
      assert.equal(s.errors.BUDGET_EXCEEDED, 1);
    }
  }
});

test('batch refuses a retry without changing the last real attempt into a page failure', async t => {
  const { data_dir, request, hits } = await setup(t);
  const job = { source: config({ retry_transient_errors: true, retry_base_ms: 10 }), request: request('/retry-once') };
  const rows = await drain(collectMany([job], { data_dir, limits: { max_total_attempts: 1 } }));
  assert.equal(rows.find(e => e.event.type === 'attempt_result').event.data.error.code, 'HTTP_ERROR');
  assert.equal(hits.length, 1);
  await checkCap(data_dir, rows.at(-1).event.data, 1);
});

for (const [name, paths, expected] of [
  ['pages', ['/ok', '/ok?2'], ['/ok', '/ok?2']],
  ['robots', ['/ok'], ['/robots.txt', '/ok']],
  ['redirect', ['/redirect'], ['/redirect', '/ok']],
  ['retry', ['/retry-once'], ['/retry-once', '/retry-once']]
]) test('local pacing cannot consume the HTTP transport deadline between ' + name, async t => {
  const { data_dir, request, hits } = await setup(t);
  const src = config({ min_interval_ms: 1100, http_timeout_ms: 400, retry_transient_errors: name === 'retry',
    max_attempts_per_request: 2, retry_base_ms: 10 }, { respect_robots_txt: name === 'robots' });
  const events = await drain(collect(request(...paths), { data_dir, source: src }));
  const s = events.at(-1).data;
  assert.equal(s.status, 'success');
  assert.equal(s.counts.network_requests, 2);
  assert.deepEqual(hits.map(h => h.url), expected);
  assert.ok(hits[1].time - hits[0].time >= 1050);
});

test('run deadline stays active while the transport clock is suspended', async t => {
  const { data_dir, request, hits } = await setup(t);
  const src = config({ min_interval_ms: 6000, http_timeout_ms: 350, run_timeout_ms: 1500 }, { respect_robots_txt: true });
  const events = await drain(collect(request('/ok'), { data_dir, source: src }));
  assert.deepEqual(hits.map(h => h.url), ['/robots.txt']);
  assert.equal(events.at(-1).data.stop_reason, 'run_timeout');
  assert.equal(events.at(-1).data.errors.BUDGET_EXCEEDED, 1);
});

const broken = {
  'missing jar': state => { delete state.cookies; },
  'null jar': state => { state.cookies = null; },
  'malformed jar': state => { state.cookies = 'not-json'; },
  'missing cookie list': state => { delete state.cookies.cookies; },
  'dropped cookie': state => { state.cookies.cookies.push(null); },
  'duplicate cookie': state => { state.cookies.cookies.push({ ...state.cookies.cookies[0] }); },
  'inconsistent settings': state => { state.cookies.enableLooseMode = true; }
};
for (const [name, damage] of Object.entries(broken)) test('HTTP session is preserved on ' + name, async t => {
  const { data_dir, request, hits } = await setup(t);
  const src = config({}, { session_ref: 'saved' });
  const run = path => collect(request(path), { source: src, data_dir });
  assert.equal((await drain(run('/set-session'))).at(-1).data.status, 'success');
  const path = join(data_dir, 'sessions', 'fixture', 'impit', 'saved', 'state.json');
  const original = await readFile(path), saved = JSON.parse(original);
  damage(saved.state);
  const damaged = JSON.stringify(saved);
  await writeFile(path, damaged);
  const events = [];
  await assert.rejects(async () => {
    for await (const event of run('/read-http-session')) events.push(event);
  }, { code: 'STORAGE_ERROR' });
  assert.deepEqual(events.map(e => e.type), ['run_started']);
  assert.equal(hits.length, 1);
  assert.equal(await readFile(path, 'utf8'), damaged);
  await writeFile(path, original);
  const recovered = await drain(resume(events[0].run_id, { data_dir }));
  assert.equal(recovered.at(-1).data.status, 'success');
  assert.equal(recovered.find(e => e.type === 'record_committed').data.payload.title, 'cookie:yes');
});

test('cookie serialization faults cannot publish a terminal run or leak the cause', async t => {
  const { data_dir, request } = await setup(t);
  const fetch = ImpitBackend.prototype.fetch;
  t.mock.method(ImpitBackend.prototype, 'fetch', async function (...args) {
    const page = await fetch.apply(this, args);
    t.mock.method(this.cookieJar, 'serialize', async () => { throw new Error('private jar detail'); });
    return page;
  });
  const events = [];
  await assert.rejects(async () => {
    for await (const event of collect(request('/set-session'), { data_dir, source: config({}, { session_ref: 'saved' }) }))
      events.push(event);
  }, error => error.code === 'STORAGE_ERROR' && !error.message.includes('private jar detail'));
  assert.ok(!events.some(e => e.type === 'run_finished'));
});

for (const fault of ['malformed body', 'oversized body', 'bad redirect']) {
  test('cookie expiry survives a ' + fault, async t => {
    const { data_dir, request, hits } = await setup(t, (req, res) => {
      if (req.url === '/expire') {
        res.setHeader('set-cookie', 'color=; Max-Age=0; Path=/');
        if (fault === 'bad redirect') return res.writeHead(302).end();
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return res.end(fault === 'malformed body' ? Buffer.from([255]) : 'x'.repeat(2048));
      }
      if (req.url === '/set') res.setHeader('set-cookie', 'color=blue; Path=/');
      res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>OK</h1>');
    });
    const src = config({ max_response_bytes: 1024 }, { session_ref: 'expiry' });
    const run = async path => (await drain(collect(request(path), { source: src, data_dir }))).at(-1).data;
    assert.equal((await run('/set')).status, 'success');
    assert.equal((await run('/expire')).status, 'failed');
    assert.equal((await run('/read')).status, 'success');
    assert.equal(hits[1].headers.cookie, 'color=blue');
    assert.equal(hits[2].headers.cookie, undefined);
  });
}
