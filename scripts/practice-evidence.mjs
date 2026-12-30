// Recompute the reduced receipt locally. Never export raw pages or records.
import assert from 'node:assert/strict';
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
  const https = [], proxy = [];
  const singleEnds = new Set();
  for (const [origin, mark] of marks) {
    if (origin === seed) continue;
    assert.ok(mark >= navigation);
    if (origin.startsWith('http:')) {
      proxy.push(origin);
      capacity += Math.max(1, slots(origin, navigation)); // Counted before proxy pacing.
      continue;
    }
    const interval = gap(origin);
    // With just one target the first wait must end exactly at the mark.
    // Only one positive-length wait can end there. Other active origins
    // with that mark need an earlier target and another browser admission.
    const single = mark - interval >= navigation && latestWaitEnd(mark, interval, fixed) === mark;
    if (single) singleEnds.add(interval === 0 ? origin : mark);
    const lastRepeat = latestWaitEnd(mark - interval, interval, fixed);
    https.push({ id: https.length, mark, gap: interval, single, lastRepeat });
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
  // HTTP targets are counted before the proxy checks robots. Only HTTPS
  // can consume an admission without a corresponding target in the count.
  assert.ok(requests >= 1 + proxy.length && requests <= capacity);
  let exhausted = false;

  // The per-k maxima above may require incompatible orders. Also check
  // a common schedule, separating a single navigation at the seed mark
  // from an earlier navigation that needs a second seed admission.
  function fits(from, leastSeed, mostSeed) {
    if ([...marks.values()].some(mark => mark < from)) return false;
    const proxyMax = proxy.reduce((sum, origin) => sum + Math.max(1, slots(origin, from)), 0);
    const lower = Math.max(0, requests - mostSeed - proxyMax);
    // A repeated HTTPS seed has the same gate as its resources. Reserve
    // navigation and the last request, then place any intermediate ones.
    const queuedSeed = seed.startsWith('https:') && mostSeed > leastSeed && gap(seed) > 0;
    const need = queuedSeed ? Math.max(0, requests - leastSeed - proxyMax) : lower;
    const room = requests - leastSeed - proxy.length;
    // Only unused admissions can cover HTTPS origins still at robots.
    const required = Math.max(0, https.length - (limit - requests));
    // First try the earliest waits. Check each proposed schedule against
    // actual dispatch opportunities. If capacity was lost, another order
    // or a later start may work. Both passes share one search budget.
    const search = { fixed, earliest: new Map(), remaining: 100000, plan: [] };
    const pending = queuedSeed ? [{ id: -1, gap: gap(seed), mark: marks.get(seed), next: from + gap(seed) }] : [];
    search.finish = more => {
      if (fitsDispatches(search.plan.concat(more), pending, need)) return true;
      search.retry = true;
      return false;
    };
    let found = firstWaitSchedule(https, from, lower, room, required, search, []);
    if (!found && search.retry && search.remaining >= 0) {
      search.plan = null;
      search.earliest.clear();
      found = firstWaitSchedule(https, from, need, room, required, search, pending);
    }
    if (search.remaining < 0) exhausted = true;
    return found;
  }
  https.sort((a, b) => a.mark - b.mark || a.gap - b.gap);
  const consistent = fits(marks.get(seed), 1, 1) || (seedSlots > 1 && fits(navigation, 2, seedSlots));
  assert.ok(consistent, exhausted ? 'Practice request schedule too complex to verify' :
    'Inconsistent practice request timing or browser budget');
}

// With the first waits fixed, every intermediate dispatch can use its
// earliest free instant. Dispatches may coincide with either endpoint,
// but none can split another origin's uninterrupted robots wait.
function fitsDispatches(plan, seed, need) {
  const pending = [...seed];
  for (const { origin, end } of plan) {
    need--;
    if (!origin.gap) return true;
    if (end < origin.mark) {
      need--;
      pending.push({ ...origin, next: end + origin.gap });
    }
  }
  for (const { gap, mark, next } of pending) {
    let at = next;
    for (const { origin, end } of plan) {
      const start = end - origin.gap;
      while (need > 0 && at <= start && at + gap <= mark) {
        need--;
        at += gap;
      }
      if (at < end) at = end;
    }
    if (at + gap <= mark) need -= Math.floor((mark - at) / gap);
  }
  return need <= 0;
}

// The remaining origins must supply between need and room targets, on
// at least required origins. A single target ends exactly at its mark.
// In the second pass a repeated origin contributes two fixed requests.
// Its pending dispatches remain optional, leaving room for later origins.
function firstWaitSchedule(origins, ready, need, room, required, search, pending) {
  if (room < required || need > room) return false;
  let extra = 0, dispatch = Infinity;
  const available = [];
  if (need <= required) pending = [];
  for (const { id, next, gap, mark } of pending) {
    const at = Math.max(ready, next);
    if (at + gap > mark) continue;
    dispatch = Math.min(dispatch, at);
    extra += Math.floor((mark - at) / gap);
    available.push(id + '@' + at);
  }
  if (!required && need <= extra) return !search.plan || search.finish([]);
  if (!origins.length || --search.remaining < 0) return false;
  const { fixed, earliest } = search;
  // With identical outstanding work an earlier finish dominates a later
  // one. The minimum target count can never be below the origin count.
  const key = [Math.max(need, required), room, required, ...origins.map(o => o.id), '/', ...available.sort()].join();
  if (earliest.get(key) <= ready) return false;
  earliest.set(key, ready);

  const shortest = Math.min(...origins.map(o => o.gap));
  // Even if all waits take the shortest gap, leftover fragments in
  // different windows cannot be pooled to fit another origin.
  if (shortest && required) {
    let slots = 0, start = ready;
    for (const stop of fixed) if (stop > start) {
      slots += Math.floor((stop - start) / shortest);
      start = stop;
    }
    if (slots < required) return false;
  }
  const repeats = [], deadlines = [], singles = [];
  let lastSingle, lastSingleOnly, total = 0;
  for (const origin of origins) {
    const { mark, gap, single, lastRepeat } = origin;
    if (ready + gap > mark) continue;
    if (single && (!gap || mark !== lastSingle)) {
      singles.push({ origin, end: mark });
      if (gap) lastSingle = mark;
    }
    let capacity = single ? 1 : 0;
    if (room >= 2 && ready + gap <= lastRepeat) {
      let start = ready;
      for (const barrier of fixed) {
        if (barrier >= start + gap) break;
        if (barrier > start) start = barrier;
      }
      const end = start + gap;
      capacity = gap ? 1 + Math.floor((mark - end) / gap) : room;
      repeats.push({ origin, end, capacity });
    }
    // Of tied origins that can only run once, keep the shortest wait.
    if (!capacity || (capacity === 1 && gap && mark === lastSingleOnly)) continue;
    if (capacity === 1 && gap) lastSingleOnly = mark;
    total += capacity;
    const due = single ? mark : lastRepeat;
    deadlines.push({ gap, deadline: usableTime(ready, due, shortest, fixed) });
  }

  // Distinct single-target ends cannot conflict because all are barriers.
  // Among single targets only the earliest end need be tried first: that
  // origin would expire if any later single went first.
  if (Math.max(need, required) <= singles.length) {
    return !search.plan || search.finish(singles.slice(0, Math.max(need, required)));
  }
  if ((!repeats.length && !extra) || total + extra < need || required + Math.max(0, required - singles.length) > room ||
      serialWaits(deadlines) < required) return false;
  function next(origin, end, min, max) {
    const rest = origins.filter(o => o !== origin && o.mark - end >= o.gap);
    if (search.plan) {
      search.plan.push({ origin, end });
      const fits = firstWaitSchedule(rest, end, Math.max(0, need - max), room - min, Math.max(0, required - 1), search, []);
      search.plan.pop();
      return fits;
    }
    const nextPending = max > min && origin.gap ? [...pending, { ...origin, next: end + origin.gap }] : pending;
    return firstWaitSchedule(rest, end, Math.max(0, need - (origin.gap ? min : max)), room - min,
      Math.max(0, required - 1), search, nextPending);
  }
  // The next action can be another first wait or the earliest pending
  // dispatch. Group simultaneous dispatches. Taking one never commits us
  // to using it if later origins already satisfy the request count.
  if (extra) {
    let balance = need;
    const after = [];
    for (const origin of pending) {
      if (origin.next > dispatch) after.push(origin);
      else if (dispatch + origin.gap <= origin.mark) {
        balance--;
        if (dispatch + 2 * origin.gap <= origin.mark)
          after.push({ ...origin, next: dispatch + origin.gap });
      }
    }
    if (firstWaitSchedule(origins, dispatch, Math.max(0, balance), room, required, search, after)) return true;
  }
  const first = singles[0];
  if (first && next(first.origin, first.end, 1, 1)) return true;
  // Try the earliest deadlines first among origins without a single-target option.
  repeats.sort((a, b) => Number(a.origin.single) - Number(b.origin.single) ||
    a.origin.lastRepeat - b.origin.lastRepeat || b.origin.gap - a.origin.gap);
  const assigned = new Set();
  let previous;
  for (const { origin, end, capacity } of repeats) {
    if (search.remaining < 0) return false;
    if (previous?.mark === origin.mark && previous.gap === origin.gap) continue;
    // If two targets suffice here, equal-length repeat-only waits can
    // be exchanged to put the earliest deadline first. This does not
    // apply to origins that might instead run once at their own mark.
    if (!origin.single && need <= required + 1) {
      if (assigned.has(origin.gap)) continue;
      assigned.add(origin.gap);
    }
    if (next(origin, end, 2, capacity)) return true;
    previous = origin;
  }
  return false;
}

// Even the shortest remaining first wait cannot use fragments cut off
// by fixed marks. Remove those fragments before bounding the queue.
function usableTime(start, end, shortest, fixed) {
  let total = 0;
  for (const stop of fixed) {
    if (stop <= start) continue;
    if (stop >= end) break;
    if (stop - start >= shortest) total += stop - start;
    start = stop;
  }
  return total + (end - start >= shortest ? end - start : 0);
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
  files.trackDirectory(join(data_dir, 'runs'));
  const dir = join(data_dir, 'runs', run_id);
  files.trackDirectory(dir);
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
