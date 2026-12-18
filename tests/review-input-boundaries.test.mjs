import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, collectMany, exportRun, loadAdapterRegistry, readRun, validateConfig, validateRequest } from '../dist/index.js';
import { discover, discoverPlugin } from '../dist/adapters/discover.js';
import { makeRecords } from '../dist/adapters/records.js';
import { parsePlugin } from '../dist/adapters/plugin.js';
import { Admission } from '../dist/core/admission.js';
import { adapterManifest, moduleCode, pluginSource } from './plugin-fixture.mjs';
import { fixture, source } from './fixture.mjs';

const page = { url: 'http://127.0.0.1/one', status: 200, media_type: 'text/html', text: '<h1>One</h1>', retry_after: null };
const post = json => source({ http_request: { method: 'POST', read_only: true, idempotent: true, endpoint: page.url, json } });
const request = (...seed_urls) => ({ schema_version: '4', source_id: 'fixture', seed_urls });
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'collector-input-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
const plugin = (body, config) => parsePlugin(page, validateConfig(pluginSource(config)), {
  binding: { id: 'mixed-pages', version: '1.0.0' }, code: moduleCode(body),
}, new AbortController().signal);

for (const previous of [0, 1]) test('deadline before admission leaves the page pending after ' + previous + ' successes', async t => {
  const site = await fixture(), data_dir = await directory(t);
  t.after(() => site.close());
  // Hold one real permit until the actual run signal expires. No dependency on
  // inter-source startup order or network timing.
  const acquire = Admission.prototype.acquire;
  let calls = 0;
  t.mock.method(Admission.prototype, 'acquire', async function (hosts, signal) {
    if (++calls <= previous) return acquire.call(this, hosts, signal);
    const release = await acquire.call(this, hosts, signal);
    try { return await acquire.call(this, hosts, signal); }
    finally { release(); }
  });
  const src = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 1600 } });
  const seeds = ['/ok', '/ok?second'].slice(0, previous + 1).map(path => site.base + path);
  const events = (await Array.fromAsync(collectMany([{ source: src, request: request(...seeds) }],
    { data_dir, limits: { concurrency: 1 } }))).map(row => row.event);
  const summary = events.at(-1).data;
  assert.equal(calls, previous + 1);
  assert.equal(site.hits.length, previous);
  assert.equal(summary.counts.attempts, previous);
  assert.equal(summary.counts.failed_pages, 0);
  assert.equal(summary.counts.pending_pages, 1);
  assert.equal(summary.counts.succeeded_pages, previous);
  assert.equal(summary.status, previous ? 'partial' : 'failed');
  assert.equal(summary.stop_reason, 'run_timeout');
  assert.equal(summary.coverage, 'capped');
  assert.equal(summary.resumable, false);
  assert.deepEqual(summary.errors, { BUDGET_EXCEEDED: 1 });
  assert.deepEqual(events.filter(e => e.type === 'warning').map(e => e.data.stage), ['runtime']);
  assert.equal(events.filter(e => e.type === 'page_result').length, previous);
  assert.deepEqual(await readRun(summary.run_id, { data_dir }), summary);
  assert.equal((await exportRun(summary.run_id, { data_dir, format: 'json' })).records, previous);
});

for (const key of ['toString', 'valueOf', 'hasOwnProperty']) test('inherited ' + key + ' cannot satisfy a required plugin field', () => {
  const cfg = validateConfig(pluginSource({ extraction: { ...pluginSource().extraction, required_fields: [key] } }));
  const rows = payload => makeRecords(page.url, cfg, crypto.randomUUID(), [payload], ['x']);
  assert.throws(() => rows({}), { code: 'CONTENT_INVALID' });
  for (const value of [0, false, 'present']) assert.equal(rows({ [key]: value })[0].payload[key], value);
});

for (const value of ['9007199254740993', '-9223372036854775808']) test('worker rejects lossy integers in nested payloads ' + value, async () => {
  const body = n => "return {api_version:'1',validation:'valid',records:[{id:'one',payload:{title:'Item',values:[{n:" + n + "}]}}]}";
  await assert.rejects(plugin(body(value)), { code: 'CONTENT_INVALID' });
  for (const exact of [value, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0.25])
    assert.equal((await plugin(body(JSON.stringify(exact)))).records[0].payload.values[0].n, exact);
});

for (const mode of ['auto', 'browser', 'stealth']) test('the built-in helper accepts screenshot evidence in ' + mode + ' mode', async () => {
  const cfg = { mode, evidence: { screenshot: true, max_bytes: 512, max_files: 1, retain_seconds: 90 } };
  const result = await plugin("return {api_version:'1',validation:'valid',records:context.extract(" + JSON.stringify(source().extraction) + ")}", cfg);
  assert.equal(result.records[0].payload.title, 'One');
  assert.throws(() => validateConfig(pluginSource({ ...cfg, mode: 'http' })), { code: 'CONFIG_INVALID' });
});

test('auto HTTP fallback commits and exports a helper record with inapplicable screenshot evidence', async t => {
  const site = await fixture(), data_dir = await directory(t);
  t.after(() => site.close());
  const manifest = await adapterManifest(join(data_dir, 'adapters'), { code: moduleCode(
    "return {api_version:'1',validation:'valid',records:context.extract(" + JSON.stringify(source().extraction) + ")}") });
  const src = pluginSource({ mode: 'auto', allowed_backends: ['impit'], respect_robots_txt: false,
    evidence: { screenshot: true, raw: true, max_files: 2, max_bytes: 4096, retain_seconds: 120 } });
  const events = await Array.fromAsync(collect({ ...request(site.base + '/ok'), source_id: src.source_id },
    { data_dir, source: src, adapter_registry: await loadAdapterRegistry(manifest) }));
  const summary = events.at(-1).data;
  assert.equal(summary.status, 'success');
  const evidence = events.find(e => e.type === 'page_result').data.evidence;
  assert.deepEqual(evidence.omitted, [{ kind: 'png', reason: 'not_applicable' }]);
  assert.deepEqual(evidence.files.map(f => f.kind), ['raw']);
  assert.deepEqual(await readRun(summary.run_id, { data_dir }), summary);
  assert.equal((await exportRun(summary.run_id, { data_dir, format: 'jsonl' })).records, 1);
});

for (const [what, input] of [
  ['reserved POST key', post(JSON.parse('{"__proto__":"discarded","ok":1}'))],
  ['non-enumerable POST key', post(Object.defineProperty({ ok: 1 }, 'hidden', { value: 2 }))],
  ['non-plain POST body', post(Object.assign(Object.create({ inherited: 1 }), { ok: 1 }))],
  ['reserved extraction key', source({ extraction: { ...source().extraction, fields: {
    ...source().extraction.fields, ['__proto__']: { selector: 'span' } } } })],
]) test('source validation rejects silently discarded fields in ' + what, () => {
  assert.throws(() => validateConfig(input), { code: 'CONFIG_INVALID' });
  assert.deepEqual(validateConfig(post({ toString: 'data', empty: null, ok: 0 })).http_request.json, { toString: 'data', empty: null, ok: 0 });
});

test('POST validation never evaluates a body field getter', () => {
  let reads = 0;
  const input = post({ get id() { reads++; return reads; } });
  assert.throws(() => validateConfig(input), { code: 'CONFIG_INVALID' });
  assert.equal(reads, 0);
});

for (const field of ['json', 'options', 'fields']) test('validation never evaluates a getter for ' + field, () => {
  const input = field === 'json' ? post({}) : field === 'options' ? pluginSource() : source();
  const parent = field === 'json' ? input.http_request : input.extraction;
  const data = parent[field] ?? {};
  let reads = 0;
  Object.defineProperty(parent, field, { enumerable: true, get() { reads++; return data; } });
  assert.throws(() => validateConfig(input), { code: 'CONFIG_INVALID' });
  assert.equal(reads, 0);
});

test('CLI validate rejects a POST field that would disappear during normalization', async t => {
  const path = join(await directory(t), 'source.json');
  await writeFile(path, JSON.stringify(post({ ['__proto__']: 1, a: 0 })));
  const result = spawnSync(process.execPath, ['dist/cli/index.js', 'validate', '--source', path], { encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, 'CONFIG_INVALID');
});

for (const part of ['\ud800','\udfff']) test('invalid Unicode seed is not merged with U+FFFD ' + part.charCodeAt(0), () => {
  const cfg = validateConfig(source());
  assert.throws(() => validateRequest(request(page.url + part, page.url + '�'), cfg), { code: 'CONFIG_INVALID' });
  assert.equal(validateRequest(request(page.url + '😀', page.url + '�'), cfg).seed_urls.length, 2);
});

for (const kind of ['next', 'link']) test('JSON and plugin reject the same malformed Unicode ' + kind + ' URL', () => {
  const invalid = '/bad\ud800', good = '/😀';
  const next = kind === 'next';
  const config = validateConfig(source({
    extraction: { adapter: 'json', fields: { id: ['id'] }, required_fields: ['id'] },
    discovery: next ? { json_next_path: ['next'] } : { json_links_path: ['links'] },
  }));
  const options = next ? { next: invalid } : { links: [invalid, good] };
  const candidates = (next ? [invalid] : [invalid, good]).map(url => ({ kind, url }));
  for (const batch of [discover({ ...page, text: JSON.stringify(options) }, config),
    discoverPlugin(page, validateConfig(pluginSource()), candidates)]) {
    assert.equal(batch.stats.invalid_urls, 1);
    assert.equal(batch.stats.pagination_rejected, Number(next));
    assert.deepEqual(batch.urls.map(e => e.url), next ? [] : [new URL(good, page.url).href]);
  }
});

test('repeated identical next links consume one slot just as in HTML discovery', () => {
  const limits = { max_links_per_page: 2 };
  const candidates = [{ url: '/detail', kind: 'link' }, ...Array(3).fill({ url: '/two', kind: 'next' })];
  const config = validateConfig(pluginSource({ limits }));
  const html = validateConfig(source({ limits, discovery: { next_selector: '.next', link_selectors: ['.detail'] } }));
  const expected = discover({ ...page, text: '<a class="next" href="/two"></a>'.repeat(3) + '<a class="detail" href="/detail"></a>' }, html);
  const batch = discoverPlugin(page, config, candidates);
  assert.deepEqual(batch.urls, expected.urls);
  assert.deepEqual(batch.stats, expected.stats);
  assert.equal(batch.stats.pagination_rejected, 0);
  assert.throws(() => discoverPlugin(page, config, [...candidates, { url: '/three', kind: 'next' }]), { code: 'CONTENT_INVALID' });
});
