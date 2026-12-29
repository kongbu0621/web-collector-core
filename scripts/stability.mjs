import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectMany, readRun, hash, eventSchema, validateConfig, validateRequest, versions } from '../dist/index.js';
import { parseUniqueJson } from '../dist/adapters/plain-json.js';
import { fixture, source } from '../tests/fixture.mjs';

async function journal(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
  assert.ok(text.endsWith('\n'), 'Incomplete workload journal');
  return text.slice(0, -1).split('\n').map(line => parseUniqueJson(line));
}

const smoke = process.argv[2] === '--smoke';
if (process.argv.length !== (smoke ? 3 : 2)) throw new Error('Usage: node scripts/stability.mjs [--smoke]');
// Optional evidence is confined to the loopback fixture. Do not export
// profiles, cookies, headers, environment variables or database contents.
const archive = process.env.COLLECTOR_STABILITY_EVIDENCE;
async function pace(dataDir, id, origin) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dataDir, 'runs', id, 'run.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('pace:' + origin);
    return parseUniqueJson(row.value);
  } finally { db.close(); }
}
async function persisted(dataDir, state) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dataDir, 'runs', state.run_id, 'run.sqlite'), { readOnly: true });
  try {
    const rows = sql => db.prepare(sql).all();
    return {
      events: rows('SELECT seq,json FROM events ORDER BY seq'),
      jobs: rows('SELECT id,url,position,status,attempts,backend,result,reported FROM jobs ORDER BY position'),
      records: rows('SELECT record_key,content_hash,json FROM records ORDER BY id'),
      integrity: rows('PRAGMA integrity_check'),
    };
  } finally { db.close(); }
}
const browser_manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(browser_manifest, 'Explicit real browser manifest required');
async function metadata(name) {
  const bytes = await readFile(new URL('../' + name, import.meta.url));
  return parseUniqueJson(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}
const armSmoke = smoke && process.platform === 'linux' && process.arch === 'arm64';
const {builds} = await metadata(armSmoke ? 'browser-locks/linux-arm64.json' : 'browsers.lock.json');
// The event schema also accepts older runtimes for historical journals.
// New runs must match this package, as in the compatibility check.
const adapterVersion = (await metadata('package.json')).version.split('-').at(-1);
const browserVersions = {
  http: [null],
  browser: [builds['chromium-full'].version, builds['chromium-headless'].version],
  stealth: [builds.camoufox.version],
};
const installed = versions();
const runs = new Set();
const limits = { concurrency: 3, per_origin_concurrency: 1, max_browsers: 2, max_total_attempts: 12 };
let started;
// Count only complete milliseconds. A partially elapsed millisecond must
// never advance the last round across the two-hour threshold.
const elapsed = () => Number((process.hrtime.bigint() - started) / 1_000_000n);
let rounds = 0, pages = 0, completedMs = 0;
const engines = { http: 'impit', browser: 'chromium', stealth: 'camoufox' };
const emit = item => console.log(JSON.stringify(item));

// Snapshot the expected configuration before handing the jobs to collectMany.
// The fixture creates canonical absolute URLs and uses no source adapter.
function plan(job) {
  const source = validateConfig(job.source);
  const request = validateRequest(job.request, source);
  return { source, request, configHash: hash({ source, request, source_adapter: null }) };
}

function checkDiscovery(stats) {
  assert.ok(Object.values(stats).every(count => count === 0), 'Unexpected fixture discovery');
}

// Each fixture GET has one attempt, one record and no redirect. Sources can
// interleave and seeds can finish in any order, so match by URL and request.
function verifyPages(events, {source: config, request, configHash}) {
  const { source_id, mode } = config;
  const last = events.at(-1);
  assert.equal(events[0]?.type, 'run_started');
  assert.equal(events[0].data.source_id, source_id);
  assert.equal(events[0].data.source_version, config.source_version);
  assert.equal(events[0].data.adapter_version, adapterVersion, 'Unexpected workload adapter version');
  assert.equal(events[0].data.source_adapter, null);
  assert.equal(events[0].data.config_hash, configHash, 'Workload configuration differs from plan');
  assert.deepEqual(events[0].data.versions, installed);
  assert.equal(last.type, 'run_finished');
  assert.ok(!runs.has(last.run_id), 'Reused workload run ID');
  runs.add(last.run_id);
  assert.ok(events.every(e => e.run_id === last.run_id));
  assert.equal(last.data.run_id, last.run_id);
  assert.equal(last.data.seq, last.seq);
  assert.equal(last.data.status, 'success');
  assert.equal(last.data.lifecycle_state, 'completed');
  assert.equal(last.data.coverage, 'complete');
  assert.equal(last.data.stop_reason, 'queue_exhausted');
  assert.equal(last.data.paused_ms, 0);
  assert.ok(last.data.elapsed_ms <= config.limits.run_timeout_ms, 'Workload run exceeds its time budget');
  assert.equal(last.data.not_before, null);
  assert.deepEqual(last.data.errors, {});
  checkDiscovery(last.data.discovery);
  const expected = new Set(request.seed_urls);
  assert.equal(expected.size, 4);
  // Browsers can also fetch subresources, which are not fixture pages.
  if (mode === 'http') assert.equal(last.data.counts.network_requests, expected.size);
  else {
    assert.ok(last.data.counts.network_requests >= expected.size, 'Missing network requests');
    assert.ok(last.data.counts.network_requests <= expected.size * config.limits.max_browser_requests,
      'Browser request budget exceeded');
  }
  for (const key of ['requested_pages', 'unique_pages', 'succeeded_pages', 'attempts', 'records'])
    assert.equal(last.data.counts[key], expected.size, key);
  for (const key of ['failed_pages', 'pending_pages']) assert.equal(last.data.counts[key], 0, key);

  const steps = events.slice(1, -1);
  assert.equal(steps.length, 4 * expected.size);
  let attemptMs = 0;
  for (let i = 0; i < steps.length; i += 4) {
    const group = steps.slice(i, i + 4);
    assert.deepEqual(group.map(e => e.type), ['attempt_started', 'attempt_result', 'record_committed', 'page_result']);
    const [started, result, record, page] = group.map(e => e.data);
    assert.ok(expected.delete(page.url), 'Unexpected or repeated fixture URL');
    const requestId = hash([source_id, 'GET', page.url]);
    for (const entry of [started, result, page]) {
      assert.equal(entry.request_id, requestId);
      assert.equal(entry.backend, engines[mode]);
      assert.equal(entry.attempt_count, 1);
    }
    assert.equal(result.outcome, 'valid');
    attemptMs += result.duration_ms;
    assert.equal(result.error, null);
    assert.equal(result.not_before, null);
    assert.ok(browserVersions[mode].includes(result.browser_version), 'Unexpected workload browser version');
    assert.equal(page.page_status, 'success');
    assert.equal(page.validation, 'valid');
    assert.equal(page.error, null);
    assert.equal(page.http_status, 200);
    assert.equal(page.final_url, page.url);
    assert.equal(page.depth, 0);
    assert.equal(page.evidence, undefined);
    checkDiscovery(page.discovery);
    assert.equal(page.record_count, 1);
    assert.equal(record.run_id, last.run_id);
    assert.equal(record.source_id, source_id);
    assert.equal(record.url, page.url);
    assert.equal(record.source_record_id, null);
    assert.equal(record.record_key, hash([source_id, 'url-position', page.url, 0]));
  }
  assert.ok(attemptMs <= last.data.elapsed_ms, 'Workload attempts exceed run time');
  return attemptMs;
}

{
  await using cleanup = new AsyncDisposableStack();
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-stability-'));
  cleanup.defer(() => rm(data_dir, {recursive: true, force: true}));
  const site = await fixture();
  cleanup.defer(() => site.close());
  started = process.hrtime.bigint();
  emit({ type: 'start', smoke, limits, versions: installed, platform: process.platform, arch: process.arch });
  do {
    site.hits.length = 0;
    const jobs = Object.keys(engines).map(mode => {
      const source_id = 'probe-' + mode;
      return {
        source: source({ source_id, mode, respect_robots_txt: false, browser: { wait_selector: 'h1' },
          limits: { run_timeout_ms: 480000, min_interval_ms: smoke ? 50 : 14000, http_timeout_ms: 60000,
            max_attempts_per_request: 1, max_total_attempts: 4, browser_timeout_ms: 90000 } }),
        request: { schema_version: '4', source_id, seed_urls: Array.from({length:4}, (_, i) =>
          site.base + (mode === 'http' ? '/ok' : '/dynamic') + '?mode=' + mode + '&round=' + rounds + '&i=' + i) },
      };
    });
    const plans = jobs.map(plan);
    const planned = plans.flatMap(({request}) => request.seed_urls);
    const streams = new Map(plans.map(({source}) => [source.source_id, []]));
    const active = new Map();
    const trace = [], sources = [];
    let peak = 0;
    for await (const {source_id, event} of collectMany(jobs, { data_dir, browser_manifest, limits })) {
      eventSchema.parse(event);
      if (event.type === 'attempt_result' && event.data.error)
        emit({ type: 'failure', source_id, elapsed_ms: elapsed(), code: event.data.error.code, stage: event.data.error.stage });
      if (event.type === 'run_finished' && event.data.status !== 'success')
        emit({ type: 'incomplete', source_id, elapsed_ms: elapsed(), reason: event.data.stop_reason, counts: event.data.counts, errors: event.data.errors });
      const events = streams.get(source_id);
      assert.ok(events, 'Unexpected workload source');
      assert.equal(event.seq, events.length + 1);
      if (event.type === 'attempt_started') {
        assert.ok(!active.has(source_id));
        active.set(source_id, event.data.request_id);
        peak = Math.max(peak, active.size);
      }
      if (event.type === 'attempt_result') {
        assert.equal(active.get(source_id), event.data.request_id);
        active.delete(source_id);
      }
      if (archive) trace.push([source_id, event.seq, elapsed(), event.type === 'attempt_result'
        ? await pace(data_dir, event.run_id, site.base) : null]);
      events.push(event);
    }
    assert.equal(active.size, 0);
    assert.equal(peak, 1);
    const counts = {};
    let attemptMs = 0, longestRunMs = 0;
    for (const expected of plans) {
      const config = expected.source;
      const events = streams.get(config.source_id);
      attemptMs += verifyPages(events, expected);
      const last = events.at(-1);
      longestRunMs = Math.max(longestRunMs, last.data.elapsed_ms);
      const state = await readRun(last.run_id, {data_dir});
      assert.deepEqual(state, last.data);
      const log = await journal(join(data_dir, state.output.events));
      assert.deepEqual(log, events);
      const rows = await journal(join(data_dir, state.output.records));
      assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
      for (const row of rows) {
        assert.equal(row.content_hash, hash(row.payload));
        assert.deepEqual(row.payload, {title: config.mode === 'http' ? '测试项目 Café' : 'Rendered by JavaScript'});
      }
      if (archive) sources.push({ events, log, rows, state, sqlite: await persisted(data_dir, state) });
      counts[config.mode] = rows.length;
      pages += rows.length;
    }
    // Check the server's observations independently of the collector and
    // its journals. Preserve multiplicity and the full query, not ordering.
    const received = [], requests = [];
    for (const hit of site.hits) {
      const url = new URL(hit.url, site.base);
      if (url.pathname !== '/ok' && url.pathname !== '/dynamic') continue;
      assert.equal(hit.method, 'GET', 'Unexpected fixture request method');
      received.push(url.href);
      if (archive) requests.push([hit.method, url.href, Math.floor(hit.time * 1000)]);
    }
    assert.deepEqual(received.sort(), planned.sort(), 'Fixture requests differ from the planned pages');
    if (archive) await writeFile(join(archive, 'round-' + rounds + '.json'),
      JSON.stringify({ round: rounds, base: site.base, trace, sources, requests }) + '\n', { flag: 'wx', mode: 0o600 });
    rounds++;
    // A clock tick during output must not turn a short round into a pass.
    const previousMs = completedMs;
    completedMs = elapsed();
    const roundMs = completedMs - previousMs;
    // The single origin serializes attempts, whose times are rounded down.
    // Runs overlap and their budgets round up, so only bound the longest.
    assert.ok(attemptMs <= roundMs, 'Serial attempts exceed round time');
    assert.ok(longestRunMs <= roundMs + 1, 'Workload run exceeds round time');
    emit({ type: 'round', rounds, elapsed_ms: completedMs, pages, counts, peak, node_rss: process.memoryUsage().rss });
  } while (!smoke && (completedMs < 7200000 || pages < 200));
}
emit({ type: 'end', rounds, pages, elapsed_ms: elapsed(), smoke });
