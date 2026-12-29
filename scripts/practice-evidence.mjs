// Recompute the reduced receipt locally. Never export raw pages or records.
import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { eventSchema, hash, readRun } from '../dist/index.js';
import { decodeJson } from './install-browsers.mjs';
import { PracticeFiles } from './practice-files.mjs';
import { maximumIntervalMs, validRunDuration } from './practice-plan.mjs';
import { configuration, content, digest, modes, plan, targets } from './practice-source.mjs';

const adapter = 's54.2';

function instant(text) {
  const ms = Date.parse(text);
  assert.equal(new Date(ms).toISOString(), text);
  return ms;
}

export function stop(row) {
  return row.http !== 200 || ![null, 'CONTENT_INVALID'].includes(row.code);
}

// Section 6.4 counts recorded blocks and human intervention as comparison
// outcomes. They never authorize another request in the live runner.
const comparable = row => row.http === 200 && [null, 'CONTENT_INVALID', 'HUMAN_REQUIRED', 'BLOCKED'].includes(row.code);
const validContent = row => row.valid_content === true && row.code === null && !row.partial && row.http === 200;

export function evaluateSamples(samples) {
  assert.ok(samples.length <= plan.length);
  const seen = new Set();
  for (const [index, sample] of samples.entries()) {
    const { kind, mode, repeat, run_id } = sample;
    assert.deepEqual({ kind, mode, repeat }, plan[index]);
    assert.equal(sample.backend, modes[mode]);
    assert.ok(!seen.has(run_id));
    seen.add(run_id);
    if (index) assert.ok(comparable(samples[index - 1]));
  }
  const aggregate = [];
  for (const kind of Object.keys(targets)) for (const mode of Object.keys(modes)) {
    const match = row => row.kind === kind && row.mode === mode;
    const expected = plan.filter(match).length;
    if (!expected) continue;
    const rows = samples.filter(match);
    const count = code => rows.filter(row => row.code === code).length;
    aggregate.push({ kind, mode, expected, trials: rows.length, not_run: expected - rows.length,
      valid: rows.filter(validContent).length, partial: rows.filter(row => row.partial).length,
      blocked: count('BLOCKED'), rate_limited: count('RATE_LIMITED'), human_required: count('HUMAN_REQUIRED'), network_error: count('NETWORK_ERROR'),
      elapsed_ms: rows.reduce((n, row) => n + row.duration_ms, 0) });
  }
  // Retain the original, stricter all-trials result alongside requirement 6.4.
  const complete = samples.length === plan.length;
  const controls = complete && samples.every(row => comparable(row) && (row.mode === 'http' || !!row.version));
  const all = controls && samples.every(validContent);
  const valid = controls && samples.slice(0, 3).every(validContent) &&
    samples.some(row => row.kind === 'antibot' && row.mode === 'stealth' && validContent(row));
  return { aggregate, acceptance: all ? 'PASS' : controls ? 'FAIL' : 'BLOCKED',
    a07: valid ? 'PASS' : controls ? 'FAIL' : 'BLOCKED' };
}

function rows(bytes) {
  if (!bytes.length) return [];
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
  assert.equal(lines.pop(), '');
  return lines.map(line => decodeJson(Buffer.from(line), 'journal', false));
}

export function checkRateLimit(events, records) {
  assert.deepEqual(events.map(event => event.type), ['run_started', 'attempt_started', 'attempt_result', 'run_paused']);
  assert.deepEqual(records, []);
  const [start, first, attempt, pause] = events.map(event => eventSchema.parse(event).data);
  assert.equal(start.status, null);
  assert.equal(first.request_id, attempt.request_id);
  assert.equal(first.attempt_count, 1);
  assert.equal(attempt.attempt_count, 1);
  assert.equal(first.backend, attempt.backend);
  assert.equal(attempt.error?.code, 'RATE_LIMITED');
  assert.equal(attempt.outcome, 'failed');
  assert.ok(attempt.not_before);
  assert.equal(pause.not_before, attempt.not_before);
  assert.equal(pause.stop_reason, 'rate_limited');
  assert.equal(pause.seq, 4);
  assert.ok(pause.counts.network_requests > 0);
  assert.deepEqual(pause.counts, { attempts: 1, requested_pages: 1, unique_pages: 1, pending_pages: 1,
    succeeded_pages: 0, failed_pages: 0, records: 0, network_requests: pause.counts.network_requests });
  return { http: null, code: attempt.error.code, stage: attempt.error.stage, retry_after_ms: attempt.error.retry_after_ms,
    records: 0, partial: false, valid_content: false, network_requests: pause.counts.network_requests };
}

// The SDK starts timing after attempt_started and stops after extraction.
// Work between a pace mark and the last observation consumes both clocks.
// Only the monotonic attempt duration is rounded down.
function earliestAttemptStart(started, last, duration, elapsed) {
  return Math.max(started, last - (duration + 1), last - elapsed);
}

export function inspectSample(spec, interval, runtime, config, events, records) {
  const { source, request } = configuration(spec, interval);
  const url = request.seed_urls[0];
  const core = { source, request, source_adapter: null };
  const config_hash = hash(core);
  const binding = hash({ adapter, versions: runtime.versions,
    browser_lock: runtime[spec.mode === 'http' ? 'http' : 'browser'] });
  assert.deepEqual(config, { ...core, config_hash, binding });
  const paused = events.at(-1)?.type === 'run_paused';
  if (!paused) assert.deepEqual(events.map(event => event.type), [
    'run_started', 'attempt_started', 'attempt_result', ...records.map(() => 'record_committed'), 'page_result', 'run_finished',
  ]);
  const { run_id, timestamp } = events[0];
  const times = events.map(event => instant(event.timestamp));
  for (const [i, event] of events.entries()) {
    eventSchema.parse(event);
    assert.equal(event.run_id, run_id);
    assert.equal(event.seq, i + 1);
    if (i) assert.ok(times[i] >= times[i - 1]);
  }
  const [start, first, attempt] = events.map(e => e.data);
  const page = events.at(-2).data, summary = events.at(-1).data;
  assert.equal(start.config_hash, config_hash);
  assert.equal(start.source_id, source.source_id);
  assert.equal(start.source_version, source.source_version);
  assert.equal(start.source_adapter, core.source_adapter);
  assert.equal(start.adapter_version, adapter);
  assert.deepEqual(start.versions, runtime.versions);
  assert.equal(first.request_id, hash([source.source_id, 'GET', url]));
  assert.equal(summary.run_id, run_id);
  assert.equal(summary.paused_ms, 0);
  // The one attempt starts after attempt_started and ends before its
  // result is emitted. The run clock rounds up to whole milliseconds.
  assert.ok(attempt.duration_ms <= times[2] - times[1] + 1);
  // The budget is closed before the completion summary is created. A
  // paused run has no finished_at. Either can stop at robots.txt itself.
  const finished = paused ? times.at(-1) : instant(summary.finished_at);
  assert.ok(finished >= times.at(-2) && finished <= times.at(-1));
  assert.ok(validRunDuration(summary.elapsed_ms, finished - times[0],
    attempt.outcome === 'valid' ? interval : 0));
  // Each exercise starts cold and allows one attempt and no redirects.
  // HTTP can send only robots and the seed. A browser can also check a
  // fresh origin's robots once per admitted request, after the seed policy.
  const network_requests = summary.counts.network_requests;
  const maximum = spec.mode === 'http' ? 2 : 1 + 2 * source.limits.max_browser_requests;
  assert.ok(network_requests <= maximum);
  const backend = modes[spec.mode];
  for (const row of paused ? [first, attempt] : [first, attempt, page]) {
    assert.equal(row.request_id, first.request_id);
    assert.equal(row.backend, backend);
    assert.equal(row.attempt_count, 1);
  }
  const name = spec.mode === 'browser' ? 'chromium-headless' : 'camoufox';
  const version = backend === 'impit' ? null : JSON.parse(runtime.browser).builds[name].version;
  if (paused) {
    const terminal = checkRateLimit(events, records);
    if (attempt.browser_version !== null) assert.equal(attempt.browser_version, version);
    return { ...spec, run_id, started_at: timestamp, finished_at: events.at(-1).timestamp,
      duration_ms: summary.elapsed_ms, backend, version: attempt.browser_version, ...terminal };
  }
  if (attempt.outcome === 'valid' || attempt.browser_version !== null) assert.equal(attempt.browser_version, version);
  assert.equal(page.url, url);
  assert.ok(page.final_url === null || page.final_url === url);
  assert.equal(page.record_count, records.length);
  const success = page.page_status === 'success';
  assert.equal(attempt.outcome, success ? 'valid' : 'failed');
  assert.equal(page.error === null, success);
  assert.equal(attempt.error?.code, page.error?.code);
  assert.equal(summary.status, success ? 'success' : 'failed');
  if (success) {
    assert.equal(attempt.not_before, null);
    assert.equal(summary.not_before, null);
    assert.ok(times[2] - times[1] >= interval);
    // Unlike the run clock, the SDK floors the monotonic attempt duration.
    assert.ok(attempt.duration_ms >= interval - 1);
    // Only the active portion is timed. Setup and finalization can fall
    // outside the budget, but a successful page is committed inside it.
    assert.ok(times.at(-2) - times[1] <= summary.elapsed_ms + 1);
    assert.ok(attempt.duration_ms <= summary.elapsed_ms);
    assert.equal(summary.lifecycle_state, 'completed');
    assert.equal(summary.stop_reason, 'queue_exhausted');
  }
  assert.equal(summary.seq, events.length);
  assert.ok(network_requests >= (success ? 2 : 0));
  assert.deepEqual(summary.counts, { attempts: 1, requested_pages: 1, unique_pages: 1, pending_pages: 0,
    succeeded_pages: Number(success), failed_pages: Number(!success), records: records.length, network_requests });
  if (!success) assert.equal(records.length, 0);
  const last = records.length ? instant(records.at(-1).collected_at) : times[1];
  let earliest = earliestAttemptStart(times[1], last, attempt.duration_ms, summary.elapsed_ms) + interval;
  const values = records.map((record, i) => {
    assert.deepEqual(record, events[i + 3].data);
    assert.equal(record.run_id, run_id);
    assert.equal(record.source_id, source.source_id);
    assert.equal(record.source_record_id, null);
    const collected = instant(record.collected_at);
    assert.ok(collected >= earliest && collected <= times[2]);
    earliest = collected;
    assert.equal(record.url, url);
    assert.equal(record.record_key, hash([source.source_id, 'url-position', url, i]));
    assert.equal(record.content_hash, hash(record.payload));
    assert.deepEqual(Object.keys(record.payload), ['text']);
    assert.equal(typeof record.payload.text, 'string');
    return record.payload.text;
  });
  const { matched, contentSha256 } = content(spec.kind, values);
  const valid_content = success && matched && page.http_status === 200 && page.validation === 'valid' &&
    page.final_url === url && summary.coverage === 'complete' && !Object.keys(summary.errors).length;
  return { ...spec, run_id, started_at: timestamp, finished_at: events.at(-1).timestamp, duration_ms: summary.elapsed_ms,
    backend, version: attempt.browser_version, http: page.http_status, records: records.length, network_requests, code: page.error?.code ?? null,
    stage: page.error?.stage ?? null, partial: records.length > 0 && !valid_content, valid_content, contentSha256 };
}

// Each cold origin starts with a robots request. Its last mark gives an
// upper bound on how many further requests could fit. It cannot establish
// the actual dispatch times or the distribution between origins.
function comparePace(db, parse, seed, source, events) {
  const [, first, attempt, next] = events;
  const summary = events.at(-1).data;
  const requests = summary.counts.network_requests;
  const limit = first.data.backend === 'impit' ? 1 : source.limits.max_browser_requests;
  const marks = new Map(), delays = new Map();
  const rows = db.prepare("SELECT key,value FROM meta WHERE key GLOB 'pace:*' OR key GLOB 'crawl_delay:*' LIMIT ?")
    .all(2 * limit + 1);
  assert.ok(rows.length <= 2 * limit);
  for (const { key, value } of rows) {
    const origin = key.slice(key.indexOf(':') + 1);
    const table = key.startsWith('pace:') ? marks : delays;
    assert.ok(!table.has(origin));
    table.set(origin, parse(value));
  }
  assert.ok(marks.has(seed) && marks.size <= limit);
  for (const [origin, delay] of delays) {
    assert.ok(marks.has(origin));
    // A cold RunStore defaults to zero and writes only a changed value.
    assert.ok(Number.isSafeInteger(delay) && delay > 0 && delay <= maximumIntervalMs);
  }
  // The seed must be requested after its policy. A secondary origin may
  // have stopped at robots when the page finished. No redirects are allowed.
  const remaining = requests - marks.size;
  assert.ok(remaining >= 1 && remaining <= limit);
  const finished = instant(attempt.timestamp);
  const hasRecords = next.type === 'record_committed';
  const collected = hasRecords ? instant(next.data.collected_at) : finished;
  // Emitting attempt_result can lag completion. For an empty page the
  // last pace mark is the latest known activity inside the attempt.
  for (const marked of marks.values()) assert.ok(Number.isSafeInteger(marked));
  const last = hasRecords ? instant(events.at(-3).data.collected_at) : Math.max(...marks.values());
  const started = earliestAttemptStart(instant(first.timestamp), last, attempt.data.duration_ms, summary.elapsed_ms);
  for (const [origin, marked] of marks) {
    const url = new URL(origin);
    assert.ok(url.origin === origin && ['http:', 'https:'].includes(url.protocol));
    assert.ok(source.allowed_hosts.includes(url.hostname) || source.resource_hosts.includes(url.hostname));
    assert.ok(started <= marked && marked <= finished && marked <= collected);
  }
  checkRequestCapacity(marks, delays, seed, source.limits.min_interval_ms, started, remaining, limit);
}

function checkRequestCapacity(marks, delays, seed, minimum, started, requests, limit) {
  const gap = origin => Math.max(minimum, delays.get(origin) ?? 0);
  function slots(origin, from) {
    const span = marks.get(origin) - from;
    assert.ok(span >= 0);
    const interval = gap(origin);
    return interval === 0 ? limit : Math.floor(span / interval);
  }

  // Every secondary origin needs a browser admission. If only one seed
  // request fits, its last mark is the navigation itself. Otherwise it
  // may be a later resource, so use the earliest possible navigation.
  const seedSlots = Math.min(slots(seed, started), requests, limit - (marks.size - 1));
  assert.ok(seedSlots >= 1);
  const navigation = seedSlots === 1 ? marks.get(seed) : started + gap(seed);
  const fixed = [...marks].filter(([origin]) => origin.startsWith('https:'))
    .map(([, mark]) => mark).sort((a, b) => a - b);
  let capacity = seedSlots;
  const https = [];
  const singleEnds = new Set();
  for (const [origin, mark] of marks) {
    if (origin === seed) continue;
    assert.ok(mark >= navigation);
    if (origin.startsWith('http:')) {
      capacity += slots(origin, navigation); // The proxy has its own queue.
      continue;
    }
    const interval = gap(origin);
    // With just one target the first wait must end exactly at the mark.
    // Only one positive-length wait can end there. Other active origins
    // with that mark need an earlier target and another browser admission.
    const single = mark - interval >= navigation && latestWaitEnd(mark, interval, fixed) === mark;
    if (single) singleEnds.add(interval === 0 ? origin : mark);
    https.push({ mark, gap: interval, single });
  }

  // Count how many origins could reach at least k targets. Reaching k
  // leaves k-1 more gaps after the first dispatch. Each bound may use a
  // different order, so their sum is an upper bound, not a reconstructed log.
  for (let k = 1; https.length && k <= requests; k++) {
    const waits = [];
    for (const { mark, gap, single } of https) {
      const targets = single ? k : Math.max(k, 2);
      const end = latestWaitEnd(mark - (targets - 1) * gap, gap, fixed);
      if (end - navigation >= gap) waits.push({ gap, deadline: end - navigation });
    }
    let possible = serialWaits(waits);
    // HTTPS spends a browser slot before robots but charges the target
    // to network_requests only after the wait.
    if (k === 1) {
      const extraAdmissions = limit - marks.size;
      possible = Math.min(possible, singleEnds.size + extraAdmissions);
      assert.ok(requests + https.length - possible <= limit);
    }
    capacity += possible;
    if (!possible || capacity >= requests) break;
  }
  assert.ok(requests <= capacity);
}

// The gate holds the queue from a cold robots request through its first
// target. Work backwards from its deadline to the latest uninterrupted
// interval. A mark at either endpoint is allowed.
function latestWaitEnd(end, gap, fixed) {
  for (let i = fixed.length - 1; i >= 0; i--) {
    if (fixed[i] <= end - gap) break;
    if (fixed[i] < end) end = fixed[i];
  }
  return end;
}

// Maximum number of first waits that can finish by their deadlines.
// In deadline order, dropping the longest wait on overflow leaves the
// most room for later origins without reducing the achievable count.
function serialWaits(waits) {
  const kept = [];
  let elapsed = 0;
  for (const { gap, deadline } of waits.sort((a, b) => a.deadline - b.deadline)) {
    kept.push(gap);
    elapsed += gap;
    if (elapsed > deadline) {
      const longest = Math.max(...kept);
      kept.splice(kept.indexOf(longest), 1);
      elapsed -= longest;
    }
  }
  return kept.length;
}

// readRun reconstructs a summary. A07 also needs the task's exact attempt
// and page, including fields such as timing that do not affect the counts.
function compareJob(db, parse, config, events) {
  const [start, first, attempt] = events;
  const paused = events.at(-1).type === 'run_paused';
  const page = paused ? null : events.at(-2);
  assert.equal(first.type, 'attempt_started');
  assert.equal(attempt.type, 'attempt_result');
  if (page) assert.equal(page.type, 'page_result');
  const { request_id, backend } = first.data;
  const rows = db.prepare(`SELECT id, url, position, depth, pagination_chain, status,
    attempts, backend, last_attempt, result, reported FROM jobs LIMIT 2`).all();
  assert.equal(rows.length, 1);
  const { pagination_chain, last_attempt, result, ...job } = rows[0];
  assert.equal(config.request.seed_urls.length, 1);
  assert.deepEqual(job, { id: request_id, url: config.request.seed_urls[0], position: 0, depth: 0,
    status: paused ? 'pending' : page.data.page_status === 'success' ? 'success' : 'failed',
    attempts: 1, backend, reported: paused ? 0 : 1 });
  assert.deepEqual(parse(pagination_chain), [request_id]);
  assert.deepEqual(parse(last_attempt), attempt);
  if (paused) assert.equal(result, null);
  else assert.deepEqual(parse(result), page.data);
  if (page?.data.page_status === 'success' && config.source.respect_robots_txt)
    comparePace(db, parse, new URL(job.url).origin, config.source, events);
  const identity = db.prepare("SELECT value FROM meta WHERE key='run_id'").get();
  assert.ok(identity);
  assert.equal(parse(identity.value), start.run_id);
}

// Compare the task, exports and journal in one read-only transaction.
export function compareJournal(dir, config, events, records, files = new PracticeFiles()) {
  const file = join(dir, 'run.sqlite');
  files.track(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN;');
    const parse = text => {
      assert.equal(typeof text, 'string');
      return decodeJson(Buffer.from(text), 'saved data', false);
    };
    assert.deepEqual(parse(db.prepare("SELECT value FROM meta WHERE key='config'").get().value), config);
    compareJob(db, parse, config, events);
    const saved = db.prepare('SELECT seq, json FROM events ORDER BY seq').all();
    assert.equal(saved.length, events.length);
    for (const [i, row] of saved.entries()) {
      assert.equal(row.seq, i + 1);
      assert.deepEqual(parse(row.json), events[i]);
    }
    const items = db.prepare('SELECT id, record_key, content_hash, acknowledged, json FROM records ORDER BY id').all();
    assert.equal(items.length, records.length);
    for (const [i, row] of items.entries()) {
      assert.equal(row.id, i + 1);
      assert.equal(row.acknowledged, 1);
      assert.equal(row.record_key, records[i].record_key);
      assert.equal(row.content_hash, records[i].content_hash);
      assert.deepEqual(parse(row.json), records[i]);
    }
  } finally { db.close(); }
  files.track(file);
}

export async function replaySample(data_dir, run_id, spec, interval, runtime, stream, files = new PracticeFiles()) {
  assert.match(run_id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.ok(lstatSync(join(data_dir, 'runs')).isDirectory());
  const dir = join(data_dir, 'runs', run_id);
  assert.ok(lstatSync(dir).isDirectory());
  const read = name => files.read(join(dir, name));
  const log = read('events.jsonl'), payload = read('records.jsonl'), input = read('config.json');
  const events = rows(log);
  if (stream) assert.deepEqual(events, stream);
  assert.equal(events[0].run_id, run_id);
  const config = decodeJson(input, 'config', false), records = rows(payload);
  const sample = inspectSample(spec, interval, runtime, config, events, records);
  compareJournal(dir, config, events, records, files);
  assert.deepEqual(decodeJson(read('state.json'), 'state', false), events.at(-1).data);
  assert.deepEqual(await readRun(run_id, { data_dir }), events.at(-1).data);
  files.recheck();
  return { ...sample, eventsSha256: digest(log), recordsSha256: digest(payload), configSha256: digest(input) };
}
