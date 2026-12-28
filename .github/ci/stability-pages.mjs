// Rebuild the loopback workload from its contract. Never trust an observed
// URL, a stored file path or a summary flag to choose inputs or files to open.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateConfig, validateRequest, eventSchema } from '../../dist/index.js';
import { parseUniqueJson } from '../../dist/adapters/plain-json.js';

const modes = { http: 'impit', browser: 'chromium', stealth: 'camoufox' };
const { builds } = JSON.parse(readFileSync('browsers.lock.json'));
const version = JSON.parse(readFileSync('package.json')).version.split('-').at(-1);
const encoding = value => {
  if (Array.isArray(value)) return '[' + value.map(encoding).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + encoding(value[k])).join(',') + '}';
};
const digest = value => createHash('sha256').update(encoding(value)).digest('hex');
function natural(n) { assert.ok(Number.isSafeInteger(n) && n >= 0); }
function keys(value, fields) { assert.deepEqual(Object.keys(value).sort(), fields.split(' ').sort()); }
function list(value, length) { assert.ok(Array.isArray(value) && value.length === length); }

function stored(text, expected) {
  // SQLite stores compact JSON. The page event and the job result can
  // legitimately serialize the same fields in different orders.
  const value = parseUniqueJson(text);
  assert.equal(text, JSON.stringify(value));
  assert.deepEqual(value, expected);
}

function plan(origin, mode, round, interval) {
  const source_id = 'probe-' + mode;
  const source = validateConfig({ schema_version: '1', source_id, allowed_hosts: ['127.0.0.1'],
    allowed_private_addresses: ['127.0.0.1'], mode, respect_robots_txt: false, browser: { wait_selector: 'h1' },
    extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] },
    limits: { run_timeout_ms: 480000, min_interval_ms: interval, http_timeout_ms: 60000,
      max_attempts_per_request: 1, max_total_attempts: 4, browser_timeout_ms: 90000 } });
  const path = mode === 'http' ? '/ok' : '/dynamic';
  const seed_urls = Array.from({ length: 4 }, (_, i) => origin + path + '?mode=' + mode + '&round=' + round + '&i=' + i);
  return fixturePlan(source, seed_urls);
}

export function fixturePlan(source, seed_urls) {
  const { source_id } = source;
  const request = validateRequest({ schema_version: '4', source_id, seed_urls }, source);
  return { source_id, seed_urls, config: digest({ source, request, source_adapter: null }) };
}

// The same event contract applies to the parallel retry probe and all
// mixed rounds. Only compare wall times within a source, never across hosts.
export function eventTime(value) {
  const time = Date.parse(value);
  assert.equal(new Date(time).toISOString(), value);
  return time;
}

export function verifyRun(events, { source_id, config }, versions, runs) {
  const state = events.at(-1).data;
  const { run_id } = state;
  assert.ok(!runs.has(run_id), 'Reused workload run ID');
  runs.add(run_id);
  let previous = -Infinity;
  for (const [i, event] of events.entries()) {
    eventSchema.parse(event);
    assert.equal(event.seq, i + 1);
    assert.equal(event.run_id, run_id);
    assert.equal(event.schema_version, '4');
    const time = eventTime(event.timestamp);
    assert.ok(time >= previous, 'Event timestamps out of order');
    previous = time;
  }
  assert.equal(events[0].type, 'run_started');
  const first = events[0].data;
  assert.equal(first.source_id, source_id);
  assert.equal(first.config_hash, config);
  assert.equal(first.source_version, '1');
  assert.equal(first.source_adapter, null);
  assert.equal(first.adapter_version, version);
  assert.deepEqual(first.versions, versions);
  assert.equal(events.at(-1).type, 'run_finished');
  assert.equal(state.seq, events.length);
  const finished = eventTime(state.finished_at);
  assert.ok(eventTime(events.at(-2).timestamp) <= finished && finished <= previous,
    'Completion outside terminal event interval');
  assert.equal(state.status, 'success');
  assert.equal(state.lifecycle_state, 'completed');
  assert.equal(state.coverage, 'complete');
  assert.equal(state.stop_reason, 'queue_exhausted');
  assert.deepEqual(state.errors, {});
  assert.equal(state.paused_ms, 0);
  assert.equal(state.not_before, null);
  assert.ok(Object.values(state.discovery).every(n => n === 0));
  assert.deepEqual(state.output, { records: 'runs/' + run_id + '/records.jsonl', events: 'runs/' + run_id + '/events.jsonl' });
  return state;
}

export function verifySuccess(group, state, { source_id, url, backend, browser_version, attempt_count, title }) {
  assert.deepEqual(group.map(e => e.type), ['attempt_started', 'attempt_result', 'record_committed', 'page_result']);
  const [start, attempt, record, page] = group.map(e => e.data);
  const request_id = digest([source_id, 'GET', url]);
  assert.deepEqual(start, { request_id, backend, attempt_count });
  natural(attempt.duration_ms);
  assert.deepEqual(attempt, { ...start, browser_version, outcome: 'valid',
    duration_ms: attempt.duration_ms, error: null, not_before: null });
  assert.deepEqual(page, { ...start, url, final_url: url, page_status: 'success', http_status: 200,
    validation: 'valid', record_count: 1, error: null, depth: 0, discovery: state.discovery });
  const collected = eventTime(record.collected_at);
  assert.ok(eventTime(group[0].timestamp) <= collected && collected <= eventTime(group[1].timestamp),
    'Collection outside successful attempt');
  const payload = { title };
  const record_key = digest([source_id, 'url-position', url, 0]), content_hash = digest(payload);
  assert.deepEqual(record, { schema_version: '4', run_id: state.run_id, source_id, record_key, content_hash, url,
    source_record_id: null, published_at: null, collected_at: record.collected_at, payload });
}

function stream(row, expected, mode, versions, runs) {
  keys(row, 'events log rows state sqlite');
  const { events, log, rows, state, sqlite } = row;
  const { source_id, seed_urls } = expected;
  const backend = modes[mode];
  const browser_version = mode === 'http' ? null : builds[mode === 'browser' ? 'chromium-headless' : 'camoufox'].version;
  keys(sqlite, 'events records jobs integrity');
  assert.deepEqual(sqlite.integrity, [{ integrity_check: 'ok' }]);
  list(events, 18);
  list(sqlite.events, 18);
  assert.deepEqual(log, events);
  assert.deepEqual(verifyRun(events, expected, versions, runs), state);
  assert.ok(state.elapsed_ms <= 480000);
  for (const [i, event] of events.entries()) {
    const entry = sqlite.events[i];
    keys(entry, 'seq json');
    assert.equal(entry.seq, event.seq);
    stored(entry.json, event);
  }
  const { network_requests, ...counts } = state.counts;
  assert.ok(mode === 'http' ? network_requests === 4 : network_requests >= 4);
  assert.deepEqual(counts, { requested_pages: 4, unique_pages: 4, succeeded_pages: 4,
    failed_pages: 0, pending_pages: 0, records: 4, attempts: 4 });
  for (const data of [rows, sqlite.records, sqlite.jobs]) list(data, 4);
  const unseen = new Set(seed_urls);
  let attemptMs = 0;
  for (let i = 0; i < 4; i++) {
    const group = events.slice(1 + 4 * i, 5 + 4 * i);
    const [, attempt, record, page] = group.map(e => e.data);
    const { url, request_id } = page;
    assert.ok(unseen.delete(url));
    const position = seed_urls.indexOf(url);
    verifySuccess(group, state, { source_id, url, backend, browser_version, attempt_count: 1,
      title: mode === 'http' ? '测试项目 Café' : 'Rendered by JavaScript' });
    attemptMs += attempt.duration_ms;
    const { record_key, content_hash } = record;
    assert.deepEqual(record, rows[i]);
    const saved = sqlite.records[i];
    assert.deepEqual(saved, { record_key, content_hash, json: saved.json });
    stored(saved.json, record);
    const job = sqlite.jobs[position];
    assert.deepEqual(job, { id: request_id, url, position, backend, attempts: 1, status: 'success', reported: 1, result: job.result });
    stored(job.result, page);
  }
  assert.ok(attemptMs <= state.elapsed_ms, 'Attempts exceed source duration');
}

// The server records performance.now() in whole microseconds. The trace
// records elapsed hrtime in whole milliseconds from one later origin.
// Every GET must admit the same offset, including across round boundaries.
export function checkHit(clock, hit, earliestMs, latestMs) {
  natural(hit);
  assert.ok(hit > (clock.last ?? 0), 'Fixture requests out of order');
  const lower = Math.max(clock.lower ?? 0, hit - (latestMs + 1) * 1000);
  const upper = Math.min(clock.upper ?? Infinity, hit + 1 - earliestMs * 1000);
  assert.ok(lower < upper, 'Fixture requests cannot fit the event trace');
  Object.assign(clock, { last: hit, lower, upper });
}

// A short fixture may exercise this component but cannot satisfy verifyArchive.
export function replayRound(raw, round, previous, start, runs, clock = {}) {
  keys(raw, 'round base trace sources requests');
  const { base, trace, sources, requests } = raw;
  assert.equal(raw.round, round.rounds - 1);
  assert.match(base, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  assert.equal(new URL(base).origin, base);
  list(sources, 3);
  list(trace, 54);
  list(requests, 12);
  const interval = start.smoke ? 50 : 14000;
  const streams = new Map();
  for (const [i, mode] of Object.keys(modes).entries()) {
    const expected = plan(base, mode, raw.round, interval);
    const row = sources[i];
    stream(row, expected, mode, start.versions, runs);
    assert.ok(row.state.elapsed_ms <= round.elapsed_ms - previous + 1);
    streams.set(expected.source_id, { queue: row.events.slice(), budget: row.state.elapsed_ms });
  }
  let active, elapsed = previous, pace = 0, hits = 0, total = 0;
  for (const entry of trace) {
    list(entry, 4);
    const [source, seq, time, at] = entry;
    natural(time);
    assert.ok(time >= elapsed && time <= round.elapsed_ms);
    elapsed = time;
    const current = streams.get(source);
    const event = current.queue.shift();
    assert.equal(event.seq, seq);
    // collectMany may buffer attempt_started. It cannot pull it until
    // the consumer has observed this source's preceding event.
    if (event.type === 'run_started' || event.type === 'page_result') current.ready = time;
    if (event.type === 'attempt_started') {
      assert.equal(active, undefined);
      active = event;
    }
    if (event.type !== 'attempt_result') { assert.equal(at, null); continue; }
    assert.equal(active.data.request_id, event.data.request_id);
    assert.ok(event.data.duration_ms <= time - current.ready, 'Attempt exceeds its trace interval');
    total += event.data.duration_ms;
    assert.ok(total <= time - previous, 'Serial attempts exceed elapsed round time');
    natural(at);
    assert.ok(Date.parse(active.timestamp) <= at && at <= Date.parse(event.timestamp),
      'Dispatch outside attempt timestamps');
    active = undefined;
    assert.ok(at >= pace + interval);
    pace = at;
    const hit = requests[hits++];
    const page = current.queue[1];
    assert.deepEqual(hit, ['GET', page.data.url, hit[2]]);
    checkHit(clock, hit[2], current.ready, time);
    current.firstHit ??= hit[2];
    assert.ok(hit[2] - current.firstHit <= current.budget * 1000, 'Requests exceed source duration');
  }
  assert.equal(hits, 12);
  assert.equal(active, undefined);
  assert.ok([...streams.values()].every(s => s.queue.length === 0));
}
