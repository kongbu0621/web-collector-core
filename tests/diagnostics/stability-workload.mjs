// Test double for a temporary copy of scripts/stability.mjs. No observations
// from this control are used for acceptance or written to the repository.
import {appendFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const fault = process.env.TEST_WORKLOAD;
const control = JSON.parse(process.env.TEST_WORKLOAD_CONTROL ?? '{}');
const summaries = new Map();
const fixtureHits = [];
const ms = 1_000_000n;
// Converting either absolute timestamp to Number before subtraction
// would lose the difference between the deadline and one nanosecond early.
const offset = 2n ** 53n + 1n;
let time = 0n, round = 0;
// Advance one millisecond per read to expose any second stop decision.
function tick() {
  const now = time;
  time += ms;
  return now;
}
process.hrtime.bigint = () => offset + tick();
Object.defineProperty(globalThis, 'performance', {value: {now: () => Number(tick()) / 1e6}});
export async function fixture() {
  await appendFile('lifecycle', 'open\n');
  if (fault === 'open-error') throw new Error('fixture open failed');
  return {
    base: 'http://fixture.invalid', hits: fixtureHits,
    async close() {
      await appendFile('lifecycle', 'close\n');
      if (fault === 'end-fraction') time += ms - 1n;
      if (fault.endsWith('close-error')) throw new Error('fixture close failed');
    },
  };
}
export const eventSchema = {parse: event => event};
export const versions = () => ({node: process.version, impit: 'test'});
export const hash = value => Array.isArray(value) || value.source ? JSON.stringify(value) : 'test';
export const validateConfig = input => {
  const config = structuredClone(input);
  config.limits.max_browser_requests ??= 200;
  return {source_version: '1', ...config};
};
export const validateRequest = input => structuredClone(input);
export const readRun = async id => summaries.get(id);

export async function* collectMany(jobs, {data_dir}) {
  round++;
  if (fault.startsWith('collect-error')) throw new Error('collection failed');
  // The second clock read crosses the threshold after round 17 is emitted.
  const [, target, delta] = /^clock:(\d+):(-?\d+)$/.exec(fault) ?? [];
  const edge = Number(target ?? 17);
  time = round < edge ? BigInt(round) * 350_000n * ms :
    round === edge ? 7_200_000n * ms + BigInt(delta ?? -ms) : 7_201_000n * ms;
  const selected = round === (control.round ?? 1);
  if (selected) time += BigInt(control.extraNs ?? 0);
  for (const {source, request} of fault === 'job-order' ? jobs.toReversed() : jobs) {
    const {source_id, mode} = source;
    const run = (selected && control[mode]) || {};
    if (fault === 'limits-drift') source.limits.min_interval_ms++;
    if (fault === 'request-drift') request.seed_urls.reverse();
    const run_id = source_id + (fault === 'reused-run' ? 1 : round);
    const events = [], records = [];
    const emit = (type, data) => events.push({type, data, seq: events.length + 1, run_id});
    const installed = versions();
    if (fault === 'versions') installed.impit = 'other';
    const config_hash = hash({source: validateConfig(source), request, source_adapter: null});
    emit('run_started', {source_id: fault === 'start-source' ? 'other' : source_id, versions: installed,
      adapter_version: run.version ?? 's54.2',
      source_version: fault === 'source-version' ? '2' : '1', source_adapter: fault === 'source-adapter' ? {} : null,
      config_hash: fault === 'wrong-hash' ? 'other' : config_hash});
    if (fault === 'warning') emit('warning', {code: 'STORAGE_ERROR'});
    const backend = {http: 'impit', browser: 'chromium', stealth: 'camoufox'}[mode];
    const urls = request.seed_urls.slice();
    if (fault === 'reverse') urls.reverse();
    if (fault === 'favicon') fixtureHits.push({url: '/favicon.ico', method: 'GET'});
    if (fault === 'icon-head') fixtureHits.push({url: '/favicon.ico', method: 'HEAD'});
    for (const [index, url] of urls.entries()) {
      const target = url.slice(new URL(url).origin.length);
      const method = fault === 'post-' + mode ? 'POST' : fault === 'head-' + mode ? 'HEAD' : 'GET';
      if (fault !== 'no-hits' && !(fault === 'missing-' + mode && url === urls[0]))
        fixtureHits.push({url: target, method});
      if (fault === 'extra-hit' && mode === 'http') fixtureHits.push({url: target, method});
      if (fault === 'replacement' && url === urls[1]) fixtureHits.at(-1).url = fixtureHits.at(-2).url;
      if (fault === 'wrong-query') fixtureHits.at(-1).url = target.replace('round=0', 'round=9');
      if (fault === 'wrong-mode') fixtureHits.at(-1).url = target.replace('mode=stealth', 'mode=browser');
      if (fault === 'old-hit' && round === 2) fixtureHits.at(-1).url = target.replace('round=1', 'round=0');
      if (fault === 'hit-order') fixtureHits.reverse();
      const request_id = hash([source_id, 'GET', url]);
      const attempt = {request_id, attempt_count: 1, backend};
      if (fault === 'backend' && mode === 'stealth') attempt.backend = 'chromium';
      if (fault === 'repeat') attempt.request_id = 'same';
      if (fault === 'foreign-request') attempt.request_id += '-other';
      emit('attempt_started', {...attempt});
      if (fault === 'unpaired') attempt.request_id += '-changed';
      const build = {http: null, browser: 'test-full', stealth: 'test-stealth'}[mode];
      let browser_version = fault === 'version-' + mode ? 'other' : build;
      if (fault === 'headless' && mode === 'browser') browser_version = 'test-headless';
      if (fault === 'null-version' && mode === 'stealth') browser_version = null;
      emit('attempt_result', {...attempt, browser_version, outcome: 'valid', error: null,
        duration_ms: run.attempts?.[index] ?? 0,
        not_before: fault === 'attempt-deferred' ? '2026-12-13T00:00:00.000Z' : null});
      const title = mode === 'http' ? '测试项目 Café' : 'Rendered by JavaScript';
      const record = {url, run_id, source_id, source_record_id: null, record_key: hash([source_id, 'url-position', url, 0]),
        content_hash: 'test', payload: {title}};
      if (fault === 'extra-payload' || fault === 'encoding') record.payload.marker = '\ufffd';
      if (fault === 'record-source') record.source_id = 'other';
      if (fault === 'record-run') record.run_id = 'other';
      if (fault === 'record-key') record.record_key = 'other';
      records.push({payload: record.payload, ...record});
      emit('record_committed', record);
      const page = {...attempt, url, final_url: url, page_status: 'success', validation: 'valid',
        record_count: 1, error: null, http_status: 200, depth: 0, discovery: {enqueued: 0}};
      if (fault === 'page-depth') page.depth = 1;
      if (fault === 'page-discovery') page.discovery.enqueued = 1;
      if (fault === 'page-evidence') page.evidence = {files: [], omitted: []};
      if (fault === 'page-failed') page.page_status = 'failed';
      if (fault === 'page-backend') page.backend = 'chromium';
      if (fault === 'page-count') page.record_count = 0;
      if (fault === 'page-id') page.request_id = 'other';
      if (fault === 'page-url') page.url = urls[0];
      if (fault === 'page-final') page.final_url = urls[0];
      if (fault !== 'page-missing') emit('page_result', page);
      if (fault === 'page-repeat') emit('page_result', page);
    }
    const output = {records: run_id + '.records', events: run_id + '.events'};
    const counts = {requested_pages: 4, unique_pages: 4, succeeded_pages: 4, failed_pages: 0,
      pending_pages: 0, attempts: 4, records: 4, network_requests: 4};
    if (fault === 'failed-count') counts.failed_pages = 1;
    if (fault === 'underreported-' + mode) counts.network_requests = 3;
    if (fault === 'extra-http' && mode === 'http') counts.network_requests++;
    if (fault === 'subresources' && mode !== 'http') counts.network_requests = run.requests ?? 7;
    const data = {run_id, seq: events.length + 1, counts, status: 'success', output,
      elapsed_ms: run.elapsed ?? 1,
      lifecycle_state: 'completed', coverage: 'complete', stop_reason: 'queue_exhausted',
      paused_ms: 0, not_before: null, errors: {}, discovery: {enqueued: 0}};
    if (fault === 'summary-state') data.lifecycle_state = 'failed';
    if (fault === 'summary-coverage') data.coverage = 'capped';
    if (fault === 'summary-stop') data.stop_reason = 'caller_cancelled';
    if (fault === 'summary-paused') data.paused_ms = 1;
    if (fault === 'summary-deferred') data.not_before = '2026-12-13T00:00:00.000Z';
    if (fault === 'summary-errors') data.errors.TIMEOUT = 1;
    if (fault === 'summary-discovery') data.discovery.enqueued = 1;
    if (fault === 'summary-run') data.run_id = 'other';
    if (fault === 'summary-seq') data.seq--;
    emit('run_finished', data);
    summaries.set(run_id, fault === 'summary' ? {...data, status: 'failed'} : data);
    if (fault === 'run') events[1].run_id = 'foreign';
    const lines = entries => entries.map(e => JSON.stringify(e) + '\n').join('');
    let recordBytes = lines(records);
    if (fault === 'duplicate') recordBytes = recordBytes.replace('"url":', '"url":"different","url":');
    if (fault === 'newline') recordBytes = recordBytes.trimEnd();
    if (fault === 'encoding') {
      const bytes = Buffer.from(recordBytes), pos = bytes.indexOf('\ufffd');
      recordBytes = Buffer.concat([bytes.subarray(0, pos), Buffer.of(0xff), bytes.subarray(pos + 3)]);
    }
    await writeFile(join(data_dir, output.records), recordBytes);
    await writeFile(join(data_dir, output.events), lines(fault === 'events' ? events.slice(1) : events));
    for (const event of events) yield {source_id, event};
  }
}
