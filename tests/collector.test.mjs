import { test, before, after } from 'node:test';
import { channel } from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, readRun, eventSchema, hash, validateConfig, capabilities } from '../dist/index.js';
import { resolveTarget } from '../dist/backends/guard-proxy.js';
import { RunStore } from '../dist/storage/run-store.js';
import { CollectorError } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

let site, root;
before(async () => { site = await fixture(); root = await mkdtemp(join(tmpdir(), 'collector-tests-')); });
after(async () => { await site.close(); await rm(root, { recursive: true, force: true }); });
const records = events => events.filter(event => event.type === 'record_committed').map(event => event.data);
const pages = events => events.filter(event => event.type === 'page_result').map(event => event.data);
const summary = events => events.at(-1).data;
async function run(paths = ['/ok'], config = source(), options = {}) {
  const events = [];
  for await (const event of collect({ schema_version: '1', source_id: config.source_id, seed_urls: paths.map(path => site.base + path) }, { source: config, data_dir: root, ...options })) {
    eventSchema.parse(event); events.push(event);
    if (event.type === 'record_committed') {
      const disk = await readFile(join(root, 'runs', event.run_id, 'records.jsonl'), 'utf8');
      assert.ok(disk.includes(event.data.content_hash), 'ack must follow durable output');
    }
  }
  assert.ok(['run_finished', 'run_paused'].includes(events.at(-1).type));
  assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
  return events;
}
test('real Impit HTTP → HTML → durable records/events → readRun', async () => {
  const events = await run();
  assert.equal(records(events)[0].payload.title, '测试项目 Café');
  assert.equal(summary(events).status, 'success');
  assert.equal(summary(events).counts.network_requests, 2);
  assert.deepEqual(await readRun(events[0].run_id, { data_dir: root }), summary(events));
  const disk = (await readFile(join(root, summary(events).output.events), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(disk, events);
  assert.ok(site.hits.some(hit => hit.headers['user-agent']?.includes('Chrome')));
  assert.ok(site.hits.every(hit => !hit.headers['proxy-authorization']), 'local proxy credentials must not reach source');
});
test('JSON object records, known zero preserved, stable source ID and hash', async () => {
  const config = source({ extraction: { adapter: 'json', records_path: ['items'], fields: { id: ['id'], title: ['title'], amount: ['amount'], unknown: ['unknown'] }, required_fields: ['title', 'amount'], id_field: 'id' } });
  const a = records(await run(['/json'], config))[0], b = records(await run(['/json'], config))[0];
  assert.equal(a.payload.amount, 0); assert.equal(a.payload.unknown, null); assert.equal(a.published_at, null);
  assert.equal(a.record_key, b.record_key); assert.equal(a.content_hash, b.content_hash); assert.notEqual(a.run_id, b.run_id);
  assert.equal(a.content_hash, hash(a.payload));
});
test('JSON empty array is successful work; missing paths and malformed JSON fail', async () => {
  const config = source({ extraction: { adapter: 'json', records_path: ['items'], fields: { title: ['title'] }, required_fields: ['title'] } });
  assert.equal(summary(await run(['/json-empty'], config)).status, 'success');
  assert.equal(pages(await run(['/json-bad'], config))[0].error.code, 'PARSE_ERROR');
  config.extraction.records_path = ['missing'];
  assert.equal(pages(await run(['/json'], config))[0].error.code, 'CONTENT_INVALID');
});
test('200 challenge, missing fields and ordinary CAPTCHA article are distinguished', async () => {
  const events = await run(['/challenge', '/invalid', '/article']);
  assert.deepEqual(pages(events).map(page => page.error?.code ?? null), ['BLOCKED', 'CONTENT_INVALID', null]);
  assert.equal(records(events).length, 1); assert.equal(summary(events).status, 'partial');
});
test('HTML list, explicit empty marker and whole-page field validation', async () => {
  const config = source({ extraction: { adapter: 'html', item_selector: 'article', empty_selector: '.empty', fields: { title: { selector: 'h1' } }, required_fields: ['title'] } });
  assert.equal(records(await run(['/items'], config)).length, 2);
  assert.equal(pages(await run(['/empty'], config))[0].validation, 'valid_empty');
  const invalid = await run(['/partial-items'], config); assert.equal(records(invalid).length, 0); assert.equal(summary(invalid).status, 'failed');
});
test('429 Retry-After, 401, 403 and 500 do not trigger hidden retries', async () => {
  const results = [];
  for (const status of [429, 401, 403, 500]) results.push(await run(['/status/' + status]));
  assert.deepEqual(results.map(events => events.find(e => e.type === 'attempt_result').data.error.code), ['RATE_LIMITED', 'AUTH_REQUIRED', 'POLICY_DENIED', 'HTTP_ERROR']);
  assert.equal(results[0].find(e => e.type === 'attempt_result').data.error.retry_after_ms, 60000);
  for (const events of results) assert.equal(summary(events).counts.attempts, 1);
});
test('rate limit stops pending work rather than ignoring Retry-After', async () => {
  const start = site.hits.length; const events = await run(['/status/429', '/ok']);
  assert.equal(summary(events).stop_reason, 'rate_limited'); assert.equal(summary(events).counts.pending_pages, 2);
  assert.ok(!site.hits.slice(start).some(hit => hit.url === '/ok'));
});
test('robots denial prevents target request', async () => {
  const start = site.hits.length;
  const events = await run(['/denied']);
  assert.equal(pages(events)[0].error.code, 'POLICY_DENIED');
  assert.ok(!site.hits.slice(start).some(hit => hit.url === '/denied'));
});
test('redirect success, redirect cap, host scope and secret redirect', async () => {
  const config = source({ limits: { min_interval_ms: 0, max_redirects: 1 } });
  const events = await run(['/redirect', '/loop', '/offsite', '/secret-redirect'], config);
  assert.equal(pages(events)[0].final_url, site.base + '/ok');
  assert.deepEqual(pages(events).slice(1).map(page => page.error.code), ['REDIRECT_LIMIT', 'POLICY_DENIED', 'POLICY_DENIED']);
  assert.ok(!JSON.stringify(events).includes('fixture-secret'));
});
test('response size is bounded after gzip decoding and encoding is honored', async () => {
  const config = source({ limits: { min_interval_ms: 0, max_response_bytes: 100 } });
  const events = await run(['/large', '/gzip', '/latin'], config);
  assert.deepEqual(pages(events).slice(0, 2).map(page => page.error.code), ['CONTENT_TOO_LARGE', 'CONTENT_TOO_LARGE']);
  assert.equal(records(events)[0].payload.title, 'Café');
});
test('header and streamed-body timeouts are bounded', async () => {
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: 80 } });
  const started = Date.now(); const events = await run(['/slow', '/slow-body'], config);
  assert.ok(Date.now() - started < 4000);
  assert.deepEqual(pages(events).map(page => page.error.code), ['TIMEOUT', 'TIMEOUT']);
});
test('URL dedup preserves distinct query values; max_pages produces capped partial result', async () => {
  const events = await run(['/query?id=1', '/query?id=1', '/query?id=2']);
  assert.equal(summary(events).counts.unique_pages, 2); assert.equal(records(events).length, 2);
  const capped = summary(await run(['/ok', '/query?id=3'], source({ limits: { min_interval_ms: 0, max_pages: 1 } })));
  assert.equal(capped.status, 'partial'); assert.equal(capped.coverage, 'capped'); assert.equal(capped.stop_reason, 'max_pages'); assert.equal(capped.counts.pending_pages, 1);
});
test('abort during request returns cancelled and preserves prior committed records', async t => {
  const controller = new AbortController();
  const requests = channel('http.server.request.start');
  const host = new URL(site.base).host;
  const cancelOnSlowRequest = ({ request }) => {
    if (request.headers.host === host && request.url === '/slow') controller.abort();
  };
  requests.subscribe(cancelOnSlowRequest);
  t.after(() => requests.unsubscribe(cancelOnSlowRequest));
  const events = await run(['/ok', '/slow'], source(), { signal: controller.signal });
  assert.ok(controller.signal.aborted);
  assert.equal(summary(events).status, 'cancelled'); assert.equal(summary(events).resumable, false);
  assert.equal(records(events).length, 1);
  assert.equal(records(events)[0].url, site.base + '/ok');
});
test('whole-run deadline produces capped failure, not success', async () => {
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 100, http_timeout_ms: 1000 } });
  const events = await run(['/slow'], config); assert.equal(summary(events).status, 'failed'); assert.equal(summary(events).stop_reason, 'run_timeout'); assert.equal(summary(events).coverage, 'capped');
});
test('early event-consumer exit cleans up without waiting for all work', async () => {
  const started = Date.now();
  for await (const event of collect({ schema_version: '1', source_id: 'fixture', seed_urls: [site.base + '/slow'] }, { source: source(), data_dir: root })) { assert.equal(event.type, 'run_started'); break; }
  assert.ok(Date.now() - started < 2000);
});
test('explicit browsers cannot silently use HTTP; doctor reports missing browser files', async () => {
  for (const mode of ['browser', 'stealth']) await assert.rejects(() => run(['/ok'], source({ mode })), { code: 'CAPABILITY_UNAVAILABLE' });
  const report = await capabilities(); assert.equal(report.backends.impit.available, true); assert.equal(report.backends.camoufox.available, false);
});
test('invalid config, mismatched source, malformed selectors and credential URL fail before fetch', async () => {
  for (const config of [source({ extra: true }), source({ limits: { concurrency: 4 } }), source({ extraction: { adapter: 'html', fields: { title: { selector: '[' } }, required_fields: ['title'] } })])
    assert.throws(() => validateConfig(config), { code: 'CONFIG_INVALID' });
  const start = site.hits.length;
  await assert.rejects(() => run(['/ok?access_token=fixture-secret']), { code: 'POLICY_DENIED' });
  await assert.rejects(async () => { for await (const _ of collect({ schema_version: '1', source_id: 'wrong', seed_urls: [site.base + '/ok'] }, { source: source(), data_dir: root })) {} }, { code: 'CONFIG_INVALID' });
  assert.equal(site.hits.length, start);
});
test('private IPv4/IPv6 and DNS answers need exact exceptions', async () => {
  const config = validateConfig(source({ allowed_hosts: ['fixture.example', '127.0.0.1', '[::1]'], allowed_private_addresses: [] }));
  for (const url of ['http://127.0.0.1/', 'http://[::1]/']) await assert.rejects(() => resolveTarget(new URL(url), config), { code: 'POLICY_DENIED' });
  await assert.rejects(() => resolveTarget(new URL('http://fixture.example/'), config, async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]), { code: 'POLICY_DENIED' });
  assert.equal(await resolveTarget(new URL('http://fixture.example/'), config, async () => [{ address: '93.184.216.34', family: 4 }]), '93.184.216.34');
  const start = site.hits.length;
  const result = await run(['/ok'], source({ allowed_private_addresses: [] }));
  assert.equal(pages(result)[0].error.code, 'POLICY_DENIED'); assert.equal(site.hits.length, start);
});
test('storage refusal and run-id traversal never overwrite existing output', async () => {
  const file = join(root, 'not-a-directory'); await writeFile(file, 'sentinel');
  await assert.rejects(() => run(['/ok'], source(), { data_dir: file }), { code: 'STORAGE_ERROR' });
  assert.equal(await readFile(file, 'utf8'), 'sentinel');
  await assert.rejects(() => readRun('../escape', { data_dir: root }), { code: 'CONFIG_INVALID' });
  await assert.rejects(() => run(['/ok'], source(), { data_dir: process.cwd() }), { code: 'CONFIG_INVALID' });
});
test('injected disk failure never emits record acknowledgement or successful terminal result', async () => {
  const append = RunStore.prototype.commitPage;
  RunStore.prototype.commitPage = async function () { throw new CollectorError('STORAGE_ERROR', 'storage', 'Injected disk-full fixture.'); };
  const events = [];
  try {
    await assert.rejects(async () => {
      for await (const event of collect({ schema_version: '1', source_id: 'fixture', seed_urls: [site.base + '/ok'] }, { source: source(), data_dir: root })) events.push(event);
    }, { code: 'STORAGE_ERROR' });
  } finally { RunStore.prototype.commitPage = append; }
  assert.ok(events.every(event => !['record_committed', 'run_finished', 'page_result'].includes(event.type)));
  assert.equal(await readFile(join(root, 'runs', events[0].run_id, 'records.jsonl'), 'utf8'), '');
  assert.equal((await readRun(events[0].run_id, { data_dir: root })).lifecycle_state, 'running');
});
test('record cap is reported as capped coverage; changed content changes hash', async () => {
  const config = source({ extraction: { adapter: 'html', item_selector: 'article', fields: { title: { selector: 'h1' } }, required_fields: ['title'] }, limits: { min_interval_ms: 0, max_records_per_page: 1 } });
  const events = await run(['/items'], config); assert.equal(summary(events).coverage, 'capped'); assert.equal(summary(events).stop_reason, 'page_budget');
  assert.notEqual(hash({ title: 'first' }), hash({ title: 'second' })); assert.equal(hash({ a: 1, b: 2 }), hash({ b: 2, a: 1 }));
});
test('run-path symlink cannot redirect output to a different directory', { skip: process.platform === 'win32' }, async () => {
  const data = await mkdtemp(join(tmpdir(), 'collector-symlink-'));
  try { await symlink(root, join(data, 'runs'), 'dir'); await assert.rejects(() => run(['/ok'], source(), { data_dir: data }), { code: 'STORAGE_ERROR' }); }
  finally { await rm(data, { recursive: true, force: true }); }
});
test('configured per-origin interval applies to redirects and robots as well as seeds', async () => {
  const start = site.hits.length;
  await run(['/redirect', '/query?id=interval'], source({ limits: { min_interval_ms: 50 } }));
  const hits = site.hits.slice(start);
  assert.equal(hits.length, 4);
  for (let i = 1; i < hits.length; i++) assert.ok(hits[i].time - hits[i - 1].time >= 40, 'interval must not be skipped');
});
test('slow API consumption does not buffer unbounded page events', async () => {
  const iterator = collect({ schema_version: '1', source_id: 'fixture', seed_urls: [site.base + '/query?id=slow-1', site.base + '/query?id=slow-2'] }, { source: source(), data_dir: root });
  assert.equal((await iterator.next()).value.type, 'run_started');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(!site.hits.some(hit => hit.url === '/query?id=slow-2'));
  assert.equal((await iterator.next()).value.type, 'attempt_started');
  assert.equal((await iterator.next()).value.type, 'attempt_result');
  assert.equal((await iterator.next()).value.type, 'record_committed');
  await iterator.return();
});
