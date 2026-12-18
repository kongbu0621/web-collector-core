import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectMany, eventSchema, exportRun, readRun, resume } from '../dist/index.js';
import { Admission } from '../dist/core/admission.js';
import { source } from './fixture.mjs';

async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'batch-retry-budget-'));
  const hits = [];
  const servers = [1, 2].map(() => createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/busy') return res.writeHead(429, { 'retry-after': '120' }).end();
    if (req.url === '/fail' || (req.url === '/once' && hits.filter(x => x === '/once').length === 1))
      return res.writeHead(503, { 'content-type': 'text/html' }).end('<h1>Later</h1>');
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>OK</h1>');
  }));
  t.after(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(data_dir, { recursive: true, force: true });
  });
  await Promise.all(servers.map((server, i) => new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.' + (i + 1), resolve))));
  function job(source_id, paths, extra = {}, ip = 1) {
    const host = '127.0.0.' + ip;
    const origin = 'http://' + host + ':' + servers[ip - 1].address().port;
    return {
      source: source({ source_id, allowed_hosts: [host], allowed_private_addresses: [host], respect_robots_txt: false,
        limits: { min_interval_ms: 0, run_timeout_ms: 5000, http_timeout_ms: 3500, retry_transient_errors: true,
          retry_base_ms: 60000, max_retry_delay_ms: 60000, ...extra } }),
      request: { schema_version: '4', source_id, seed_urls: paths.map(path => origin + path) },
    };
  }
  async function run(jobs, limits) {
    const all = await Array.fromAsync(collectMany(jobs, { data_dir, limits, signal: t.signal }));
    const streams = {};
    for (const { source: { source_id } } of jobs) {
      const events = all.filter(x => x.source_id === source_id).map(x => x.event);
      for (const [i, event] of events.entries()) {
        eventSchema.parse(event);
        assert.equal(event.seq, i + 1);
      }
      const end = events.at(-1).data;
      assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
      assert.equal(end.counts.attempts, events.filter(x => x.type === 'attempt_started').length);
      assert.equal((await exportRun(end.run_id, { data_dir, format: 'json' })).records, end.counts.records);
      streams[source_id] = events;
    }
    return streams;
  }
  return { job, run, hits, data_dir };
}

function capped(events, prior = 0) {
  const end = events.at(-1).data;
  assert.equal(end.stop_reason, 'max_total_attempts');
  assert.equal(end.coverage, 'capped');
  assert.equal(end.status, prior ? 'partial' : 'failed');
  assert.equal(end.counts.failed_pages, 0);
  assert.equal(end.counts.pending_pages, 1);
  assert.equal(end.counts.succeeded_pages, prior);
  assert.equal(end.counts.network_requests, prior + 1);
  assert.equal(events.filter(x => x.type === 'page_result').length, prior);
  const [result, warning, finished] = events.slice(-3);
  assert.equal(result.type, 'attempt_result');
  assert.equal(result.data.error.code, 'HTTP_ERROR');
  assert.ok(Date.parse(result.data.not_before) > 0);
  assert.equal(warning.type, 'warning');
  assert.equal(warning.data.stage, 'batch');
  assert.equal(warning.data.code, 'BUDGET_EXCEEDED');
  assert.equal(finished.type, 'run_finished');
}

for (const prior of [0, 1]) for (const retry_base_ms of [1, 60000]) {
  test('S5.4 final batch attempt preserves pending work / prior ' + prior + ' retry ' + retry_base_ms, async t => {
    const { job, run, hits } = await setup(t);
    const paths = prior ? ['/ok', '/fail'] : ['/fail'];
    const { a } = await run([job('a', paths, { retry_base_ms })], { max_total_attempts: 1 + prior });
    assert.deepEqual(hits, paths);
    capped(a, prior);
  });
}

// Release the first permit before the other source tries to spend the last
// attempt. The first handler enters backoff synchronously after release.
for (const [name, path, ip, max_total_attempts] of [
  ['disjoint', '/ok', 2, 2], ['overlap', '/ok', 1, 2], ['last attempt 429', '/busy', 1, 2],
  ['budget still available', '/ok', 1, 3],
]) {
  test('S5.4 peer commits during retry backoff / ' + name, { timeout: 16000 }, async t => {
    const { job, run, hits, data_dir } = await setup(t);
    const ready = Promise.withResolvers();
    const { acquire } = Admission.prototype;
    t.mock.method(Admission.prototype, 'acquire', async function (hosts, signal) {
      if (hosts.includes('peer.example')) await ready.promise;
      const permit = await acquire.call(this, hosts, signal);
      if (hosts.includes('peer.example')) return permit;
      return Object.assign(() => { permit(); ready.resolve(); }, { commit: permit.commit });
    });
    const peer = job('b', [path], {}, ip);
    peer.source.resource_hosts = ['peer.example'];
    const more = max_total_attempts === 3;
    const { a, b } = await run([job('a', ['/once'], more ? { retry_base_ms: 1200 } : {}), peer],
      { concurrency: 2, per_origin_concurrency: 2, max_total_attempts });
    assert.deepEqual(hits, more ? ['/once', path, '/once'] : ['/once', path]);
    if (path === '/busy') {
      const deadline = b.at(-1).data.not_before;
      assert.ok(Date.parse(deadline) > Date.now());
      for (const events of [a, b]) {
        const last = events.at(-1);
        assert.equal(last.type, 'run_paused');
        assert.equal(last.data.not_before, deadline);
        assert.equal(last.data.counts.pending_pages, 1);
        const again = await Array.fromAsync(resume(last.run_id, { data_dir }));
        assert.equal(again.at(-1).data.not_before, deadline);
      }
      assert.equal(hits.length, 2);
    } else {
      assert.equal(b.at(-1).data.status, 'success');
      if (more) {
        assert.equal(a.at(-1).data.status, 'success');
        const first = a.find(e => e.type === 'attempt_result');
        const second = a.filter(e => e.type === 'attempt_started')[1];
        assert.ok(Date.parse(second.timestamp) >= Date.parse(first.data.not_before));
      } else capped(a);
    }
  });
}

for (const per_origin_concurrency of [1, 2]) {
  test('S5.4 shared final 429 with per-host capacity ' + per_origin_concurrency, async t => {
    const { job, run, hits } = await setup(t);
    // Both contenders must be queued before the final start commits.
    const queued = Promise.withResolvers();
    const { acquire } = Admission.prototype;
    let entered = 0;
    t.mock.method(Admission.prototype, 'acquire', async function (...args) {
      const pending = acquire.apply(this, args);
      if (++entered === 2) queued.resolve();
      const permit = await pending;
      await queued.promise;
      return permit;
    });
    const { a, b } = await run([job('a', ['/busy']), job('b', ['/busy'])],
      { concurrency: 2, per_origin_concurrency, max_total_attempts: 1 });
    assert.deepEqual(hits, ['/busy']);
    const ends = [a.at(-1), b.at(-1)];
    assert.deepEqual(ends.map(e => e.data.counts.attempts).sort(), [0, 1]);
    assert.ok(ends.every(e => e.type === 'run_paused' && e.data.stop_reason === 'rate_limited'));
    assert.equal(ends[0].data.not_before, ends[1].data.not_before);
    assert.ok(Date.parse(ends[0].data.not_before) > Date.now());
  });
}

for (const [name, extra, reason] of [
  ['local attempt cap', { max_total_attempts: 1 }, 'page_budget'],
  ['local request cap', { max_attempts_per_request: 1 }, 'page_budget'],
  ['no retry policy', { retry_transient_errors: false }, 'page_failures'],
]) {
  test('S5.4 preserve ' + name + ' on final batch attempt', async t => {
    const { job, run, hits } = await setup(t);
    const { a } = await run([job('a', ['/fail'], extra)], { max_total_attempts: 1 });
    assert.deepEqual(hits, ['/fail']);
    assert.equal(a.at(-1).data.stop_reason, reason);
    assert.equal(a.at(-1).data.counts.failed_pages, 1);
    assert.equal(a.at(-1).data.counts.pending_pages, 0);
  });
}
