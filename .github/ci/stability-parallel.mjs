import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { source } from '../../tests/fixture.mjs';
import { checkDelivery } from '../../scripts/cli-delivery.mjs';
import { eventTime, fixturePlan, verifyRun, verifySuccess } from './stability-pages.mjs';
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

// Reconstruct the expected probe without trusting the recorded hash or
// deriving the retry policy from the events under review.
function plan(source_id, host, origin) {
  const source = sdk.validateConfig({ schema_version: '1', source_id, mode: 'http',
    allowed_hosts: [host], allowed_private_addresses: [host], respect_robots_txt: false,
    extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] },
    limits: { retry_transient_errors: true, http_timeout_ms: 10000, run_timeout_ms: 60000,
      min_interval_ms: 200, max_attempts_per_request: 2, max_total_attempts: 3, retry_base_ms: 500 } });
  return fixturePlan(source, [origin + '/slow', origin + '/retry-once']);
}

function verifyRetry(events) {
  const start = events[5].data, result = events[6].data;
  assert.deepEqual(start, { request_id: events[7].data.request_id, backend: 'impit', attempt_count: 1 });
  assert.deepEqual(result, { ...start, duration_ms: result.duration_ms, outcome: 'failed', browser_version: null,
    error: { code: 'HTTP_ERROR', stage: 'http', retryable: true, backend: 'impit', attempt_count: 1,
      message: 'Source returned an unsuccessful HTTP status.', retry_after_ms: null },
    not_before: result.not_before });
  // The deadline is computed after the 503 and before emitting the result.
  // Emitting that result may itself take time.
  const due = eventTime(result.not_before);
  const decision = due - 500;
  assert.ok(eventTime(events[5].timestamp) <= decision && decision <= eventTime(events[6].timestamp),
    'Retry deadline outside failed attempt');
  assert.ok(eventTime(events[7].timestamp) >= due, 'Early retry');
}

export function replayParallel(raw, availableNs = Infinity, { versions = sdk.versions(), runs = new Set() } = {}) {
  const { hits, trace, streams, limits } = raw;
  assert.deepEqual(Object.keys(raw).sort(), ['hits', 'limits', 'streams', 'trace']);
  assert.deepEqual(limits, { concurrency: 2, per_origin_concurrency: 1, max_browsers: 1, max_total_attempts: 6 });
  const names = ['first', 'second'];
  const probes = new Map();
  assert.deepEqual(Object.keys(streams).sort(), names);
  assert.ok(Array.isArray(hits) && hits.length === 2);
  // The second /slow handler sends both replies synchronously. Neither
  // client can resume JS and stop its attempt timer inside that handler.
  const slowEnd = Math.max(...hits.map(log => log[0][4]));
  for (const [i, name] of names.entries()) {
    const events = streams[name];
    assert.equal(events.length, 12);
    assert.deepEqual(events.slice(5, 7).map(e => e.type), ['attempt_started', 'attempt_result']);
    const base = new URL(events[4].data.url);
    assert.equal(base.hostname, '127.0.0.' + (i + 1));
    assert.ok(base.protocol === 'http:' && Number(base.port) > 0);
    const expected = plan(name, base.hostname, base.origin);
    const end = verifyRun(events, expected, versions, runs);
    for (const [at, path, count] of [[1, '/slow', 1], [7, '/retry-once', 2]]) {
      verifySuccess(events.slice(at, at + 4), end, { source_id: name, url: base.origin + path,
        backend: 'impit', browser_version: null, attempt_count: count, title: name + path });
    }
    verifyRetry(events);
    assert.deepEqual(end.counts, { requested_pages: 2, unique_pages: 2, succeeded_pages: 2, failed_pages: 0,
      pending_pages: 0, records: 2, attempts: 3, network_requests: 3 });
    const results = [events[2].data, events[6].data, events[8].data];
    assert.ok(end.elapsed_ms <= 60000, 'Parallel run exceeds timeout');
    assert.ok(results.reduce((sum, r) => sum + r.duration_ms, 0) <= end.elapsed_ms,
      'Parallel attempts exceed source duration');
    const log = hits[i];
    assert.deepEqual(log.map(row => row.slice(0, 3)), [['GET', '/slow', 200], ['GET', '/retry-once', 503],
      ['GET', '/retry-once', 200]]);
    let previous = 0;
    for (const row of log) {
      assert.equal(row.length, 5);
      assert.ok([row[3], row[4]].every(Number.isSafeInteger));
      assert.ok(previous < row[3] && row[3] <= row[4]);
      previous = row[4];
    }
    assert.ok(log[2][3] - log[1][4] >= 500000);
    // Keep the original readings for reply order. Apply the shared lower
    // bound to the duration, subsequent attempts and merged delivery alike.
    const timeline = [log[0].with(4, slowEnd), ...log.slice(1)];
    for (const [index, row] of timeline.entries()) {
      // The server sees only part of the attempt. Its two readings are
      // floored to us while the attempt duration is floored to ms.
      assert.ok(row[4] - row[3] <= (results[index].duration_ms + 1) * 1000,
        'Response longer than attempt');
    }
    checkParallelTiming(timeline, results, end.elapsed_ms, availableNs);
    probes.set(name, { events, log: timeline, budget: end.elapsed_ms * 1000 });
  }
  checkSlowReplies(hits);
  const active = new Set(), positions = { first: 0, second: 0 };
  let peak = 0;
  assert.ok(Array.isArray(trace));
  for (const entry of trace) {
    assert.ok(Array.isArray(entry) && entry.length === 2);
    const [name, seq] = entry;
    assert.ok(names.includes(name));
    assert.equal(seq, ++positions[name]);
    const event = streams[name][seq - 1];
    if (event.type === 'attempt_started') {
      assert.ok(!active.has(name));
      active.add(name);
      peak = Math.max(peak, active.size);
    } else if (event.type === 'attempt_result') {
      // Neither /slow response is released until both GETs have arrived.
      if (seq === 3) assert.ok(names.every(n => positions[n] >= 2), 'Missing peer at first response');
      assert.ok(active.delete(name));
    }
  }
  assert.deepEqual(positions, { first: 12, second: 12 });
  assert.equal(active.size, 0);
  assert.equal(peak, 2);
  checkParallelDelivery(trace, probes, availableNs);
  return { peak, sources: 2, pages: 4, retries: 2 };
}

// Keep the earliest feasible microsecond for every timer endpoint and
// delivery. A lower bound can also propagate backwards through a timer's
// maximum duration. Equal readings at a callback boundary are possible.
export function checkParallelDelivery(trace, probes, availableNs) {
  const nodes = [], edges = [], busy = [];
  function instant() {
    const point = { time: 0, latest: Infinity };
    nodes.push(point);
    return point;
  }
  function after(from, to, delay = 0) {
    edges.push({ from, to, delay });
  }
  function timer(min, max) {
    const start = instant(), end = instant();
    after(start, end, min);
    after(end, start, -max);
    return { start, end };
  }

  // The first /slow handler yields. Only the second drains both replies.
  const slow = [...probes.values()].map(p => p.log[0]);
  busy.push([Math.max(...slow.map(row => row[3])), Math.max(...slow.map(row => row[4]))]);
  const progress = new Map();
  for (const [name, { log, budget }] of probes) {
    for (const row of log.slice(1)) busy.push([row[3], row[4]]);
    // Source elapsed time is rounded up, attempt duration down.
    progress.set(name, { source: timer(Math.max(0, budget - 1000), budget), next: 0 });
  }
  let previous;
  for (const [name, seq] of trace) {
    const { events, log } = probes.get(name);
    const state = progress.get(name);
    const delivered = instant();
    if (previous) after(previous, delivered);
    const { type } = events[seq - 1];
    if (type === 'attempt_started') {
      const [, , , arrival, reply] = log[state.next++];
      const duration = events[seq].data.duration_ms * 1000;
      const attempt = state.attempt = timer(duration, duration + 1000);
      attempt.start.latest = arrival;
      attempt.end.time = reply;
      // collectMany prefetches one event. The start can still be queued
      // when the attempt runs, but the previous event must be delivered.
      after(state.source.start, delivered);
      after(state.source.start, attempt.start);
      after(state.previous, attempt.start);
    } else if (type === 'attempt_result') {
      after(state.attempt.end, delivered);
    } else if (type === 'record_committed') {
      after(delivered, state.source.end);
    } else if (type === 'run_finished') {
      after(state.source.end, delivered);
    }
    state.previous = previous = delivered;
  }

  // No JS timer reading or delivery can take place inside a synchronous
  // callback. Each point can skip each disjoint interval at most once.
  // Between skips, a simple path needs at most nodes.length - 1 edges.
  let remaining = nodes.length;
  while (remaining > 0) {
    let changed = false, skipped = false;
    for (const { from, to, delay } of edges) {
      const next = from.time + delay;
      if (next <= to.time) continue;
      const callback = busy.find(([begin, end]) => begin < next && next < end);
      to.time = callback ? callback[1] : next;
      if (callback) skipped = true;
      assert.ok(Number.isSafeInteger(to.time) && to.time <= to.latest, 'Request before delivery order permits it');
      assert.ok(to.time * 1000 <= availableNs, 'Parallel delivery order exceeds worker setup time');
      changed = true;
    }
    if (!changed) return;
    remaining = skipped ? nodes.length : remaining - 1;
  }
  assert.fail('Parallel delivery order contradicts source durations');
}

// An attempt contains its server callback. For one source, the next
// attempt cannot start before the previous one finishes. All three use
// performance.now(), so the bounds below share a microsecond time origin.
export function checkParallelTiming(log, results, elapsedMs, availableNs) {
  let earliestEnd = 0, latestStart = Infinity, spent = 0;
  for (const [i, row] of log.entries()) {
    const [, , , arrival, reply] = row;
    // The duration is a lower bound in whole ms. Server times are floored
    // to us, so equal readings at either boundary are possible.
    assert.ok(earliestEnd <= arrival, 'Parallel attempt extends past the next arrival');
    latestStart = Math.min(latestStart, arrival - spent);
    const duration = results[i].duration_ms * 1000;
    earliestEnd = Math.max(reply, earliestEnd + duration);
    spent += duration;
  }
  assert.ok(earliestEnd - latestStart <= elapsedMs * 1000, 'Parallel requests exceed source duration');
  // Source budgets round up. Both sources may use the same setup time.
  assert.ok(earliestEnd * 1000 <= availableNs && elapsedMs <= Math.ceil(availableNs / 1_000_000),
    'Parallel requests exceed worker setup time');
}

// The second /slow handler drains pending synchronously in arrival order.
// Equal microsecond readings do not distinguish two successive callbacks.
export function checkSlowReplies(hits) {
  const [a, b] = hits.map(log => log[0]);
  assert.ok(Math.max(a[3], b[3]) <= Math.min(a[4], b[4]), 'Missing slow request overlap');
  if (a[3] !== b[3])
    assert.ok(a[3] < b[3] ? a[4] <= b[4] : b[4] <= a[4], 'Slow replies out of arrival order');
  assert.ok(Math.max(a[4], b[4]) <= Math.min(...hits.map(log => log[1][3])),
    'Retry request before both slow replies');
  // Each later handler records both readings without yielding. A request
  // on the other port can run before or after it, never in the middle.
  for (const left of hits[0].slice(1)) for (const right of hits[1].slice(1)) {
    assert.ok(left[4] <= right[3] || right[4] <= left[3], 'Overlapping retry callbacks');
  }
}
