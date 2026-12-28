import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { source } from '../../tests/fixture.mjs';
import { checkDelivery } from '../../scripts/cli-delivery.mjs';
import * as sdk from '../../dist/index.js';

export async function parallel(root) {
  await using cleanup = new AsyncDisposableStack();
  const data_dir = join(root, 'parallel');
  const sites = [], jobs = [], trace = [], streams = new Map();
  const pending = [];
  for (const source_id of ['first', 'second']) {
    // The scheduler limits by hostname. Ports alone do not separate the
    // two sources. Hold the first two responses until both GETs are live.
    const host = '127.0.0.' + (sites.length + 1), hits = [];
    const server = createServer((req, res) => {
      const code = req.url === '/retry-once' && hits.length === 1 ? 503 : 200;
      const hit = [req.method, req.url, code, Math.floor(performance.now() * 1000)];
      hits.push(hit);
      const reply = () => {
        hit.push(Math.floor(performance.now() * 1000));
        res.writeHead(code, { 'Content-Type': 'text/html' }).end('<h1>' + source_id + req.url + '</h1>');
      };
      if (req.url !== '/slow') return reply();
      pending.push(reply);
      if (pending.length === 2) for (const done of pending) done();
    });
    await once(server.listen(0, host), 'listening');
    cleanup.defer(() => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }));
    const site = { base: 'http://' + host + ':' + server.address().port, hits };
    sites.push(site);
    streams.set(source_id, []);
    jobs.push({
      source: source({ source_id, allowed_hosts: [host], allowed_private_addresses: [host], respect_robots_txt: false, limits: { retry_transient_errors: true,
        http_timeout_ms: 10000, run_timeout_ms: 60000, min_interval_ms: 200,
        max_attempts_per_request: 2, max_total_attempts: 3, retry_base_ms: 500 } }),
      request: { schema_version: '4', source_id, seed_urls: [site.base + '/slow', site.base + '/retry-once'] },
    });
  }
  const limits = { concurrency: 2, per_origin_concurrency: 1, max_browsers: 1, max_total_attempts: 6 };
  for await (const { source_id, event } of sdk.collectMany(jobs, { data_dir, limits })) {
    streams.get(source_id).push(event);
    trace.push([source_id, event.seq]);
  }
  for (const events of streams.values())
    await checkDelivery(Buffer.from(events.map(e => JSON.stringify(e) + '\n').join('')), data_dir, sdk);
  const hits = sites.map(site => site.hits);
  return { limits, trace, streams: Object.fromEntries(streams), hits };
}

export function replayParallel({ hits, trace, streams, limits }, availableNs = Infinity) {
  assert.deepEqual(limits, { concurrency: 2, per_origin_concurrency: 1, max_browsers: 1, max_total_attempts: 6 });
  const names = ['first', 'second'];
  assert.deepEqual(Object.keys(streams).sort(), names);
  assert.equal(hits.length, 2);
  const ids = new Set();
  for (const [i, name] of names.entries()) {
    const events = streams[name];
    const run = events[0].run_id;
    assert.ok(!ids.has(run));
    ids.add(run);
    assert.deepEqual(events.map(e => e.type), ['run_started', 'attempt_started', 'attempt_result', 'record_committed',
      'page_result', 'attempt_started', 'attempt_result', 'attempt_started', 'attempt_result', 'record_committed',
      'page_result', 'run_finished']);
    for (const [index, event] of events.entries()) {
      sdk.eventSchema.parse(event);
      assert.equal(event.run_id, run);
      assert.equal(event.seq, index + 1);
    }
    assert.equal(events[0].data.source_id, name);
    const end = events.at(-1).data;
    assert.equal(end.status, 'success');
    assert.deepEqual(end.counts, { requested_pages: 2, unique_pages: 2, succeeded_pages: 2, failed_pages: 0,
      pending_pages: 0, records: 2, attempts: 3, network_requests: 3 });
    const results = [events[2].data, events[6].data, events[8].data];
    assert.ok(end.elapsed_ms <= 60000, 'Parallel run exceeds timeout');
    assert.ok(results.reduce((sum, r) => sum + r.duration_ms, 0) <= end.elapsed_ms,
      'Parallel attempts exceed source duration');
    assert.deepEqual(results.map(a => [a.backend, a.outcome, a.attempt_count, a.error?.code ?? null]),
      [['impit','valid',1,null], ['impit','failed',1,'HTTP_ERROR'], ['impit','valid',2,null]]);
    assert.equal(results[1].error.retryable, true);
    assert.ok(Date.parse(events[7].timestamp) >= Date.parse(results[1].not_before));
    assert.equal(results[1].request_id, results[2].request_id);
    const base = new URL(events[4].data.url);
    assert.equal(base.hostname, '127.0.0.' + (i + 1));
    assert.equal(base.protocol, 'http:');
    for (const [nr, path] of [[4,'/slow'], [10,'/retry-once']]) {
      const page = events[nr].data;
      assert.equal(page.url, base.origin + path);
      assert.equal(page.final_url, page.url);
      assert.equal(page.page_status, 'success');
      assert.equal(page.http_status, 200);
      assert.equal(page.request_id, sdk.hash([name, 'GET', page.url]));
      const record = events[nr - 1].data;
      assert.equal(record.url, page.url);
      assert.deepEqual(record.payload, { title: name + path });
      assert.equal(record.content_hash, sdk.hash(record.payload));
    }
    for (const [at, result] of [[1, 0], [5, 1], [7, 2]]) {
      const start = events[at].data;
      assert.equal(results[result].request_id, events[at === 1 ? 4 : 10].data.request_id);
      assert.equal(start.request_id, results[result].request_id);
      assert.equal(start.attempt_count, results[result].attempt_count);
    }
    const log = hits[i];
    assert.deepEqual(log.map(row => row.slice(0, 3)), [['GET', '/slow', 200], ['GET', '/retry-once', 503],
      ['GET', '/retry-once', 200]]);
    let previous = 0;
    for (const row of log) {
      assert.equal(row.length, 5);
      assert.ok([row[3],row[4]].every(Number.isSafeInteger));
      assert.ok(previous < row[3] && row[3] <= row[4]);
      previous = row[4];
    }
    assert.ok(log[2][3] - log[1][4] >= 500000);
    assert.ok(log[2][4] - log[0][3] <= end.elapsed_ms * 1000, 'Parallel requests exceed source duration');
    assert.ok(log[2][4] * 1000 <= availableNs, 'Parallel requests exceed worker setup time');
  }
  assert.ok(Math.max(...hits.map(h => h[0][3])) <= Math.min(...hits.map(h => h[0][4])));
  const active = new Set(), positions = { first: 0, second: 0 };
  let peak = 0;
  for (const [name, seq] of trace) {
    assert.ok(names.includes(name));
    assert.equal(seq, ++positions[name]);
    const event = streams[name][seq - 1];
    if (event.type === 'attempt_started') {
      assert.ok(!active.has(name));
      active.add(name);
      peak = Math.max(peak, active.size);
    } else if (event.type === 'attempt_result') assert.ok(active.delete(name));
  }
  assert.deepEqual(positions, { first: 12, second: 12 });
  assert.equal(active.size, 0);
  assert.equal(peak, 2);
  return { peak, sources: 2, pages: 4, retries: 2 };
}
