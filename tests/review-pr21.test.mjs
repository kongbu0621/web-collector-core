import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { collect, resume, readRun, exportRun, planCleanup, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { isChallenge } from '../dist/backends/impit.js';
import { discoverySource } from './discovery-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = text => ({ url: origin + '/list/start', media_type: 'text/html', text });
const source = discoverySource({
  respect_robots_txt: false,
  discovery: { next_selector: '.next', link_selectors: ['.detail'] },
  limits: { min_interval_ms: 0, max_links_per_page: 2 }
});
const config = validateConfig(source);
const live = '<a class="next" href="p2">Next</a><a class="detail" href="item">Item</a>';
const decoy = '<a class="next" href="draft">Draft</a><a class="detail" href="preview">Preview</a>';
const targets = path => [{ kind: 'next', url: origin + path + 'p2' }, { kind: 'link', url: origin + path + 'item' }];

for (const [name, html, path] of [
  ['SVG before HTML', '<svg><base href="/svg/"/></svg><base href="/book/">', '/book/'],
  ['MathML before HTML', '<math><base href="/math/"/></math><base href="/book/">', '/book/'],
  ['foreign base only', '<svg><base href="/svg/"/></svg>', '/list/'],
  ['invalid foreign base', '<math><base href="http://["/></math>', '/list/'],
  ['template base', '<template><base href="/draft/"></template><base href="/book/">', '/book/'],
  ['nested template', '<template><template><base href="http://["></template></template>', '/list/'],
  ['template in body', '<body><template><base href="https://example.org/"></template>', '/list/'],
  ['first empty href', '<base href=""><base href="/later/">', '/list/'],
  ['relative href', '<base target="_blank"><base href="../book/"><base href="/later/">', '/book/'],
  ['HTML in foreignObject', '<svg><foreignObject><base href="/html/"></foreignObject></svg>', '/html/'],
  ['HTML in mtext', '<math><mtext><base href="/html/"></mtext></math>', '/html/'],
]) test('discovery uses the first document HTML base with href: ' + name, () => {
  assert.deepEqual(discover(page(html + live), config).urls, targets(path));
});

test('template links neither paginate nor consume the per-page limit', () => {
  const result = discover(page('<template>' + decoy + '</template>' + live), config);
  assert.deepEqual(result.urls, targets('/list/'));
  assert.equal(result.stats.link_limited, 0);
});
test('template-only links end discovery without rejection counters', () => {
  const result = discover(page('<template>' + decoy + '<a class="detail"></a></template>'), config);
  assert.deepEqual(result.urls, []);
  assert.ok(Object.values(result.stats).every(n => n === 0));
});
test('template exclusion precedes positional selectors', () => {
  const first = validateConfig(discoverySource({ discovery: { next_selector: '.next:first' } }));
  const html = '<template>' + decoy + '</template><link class="next" href="p2">';
  assert.deepEqual(discover(page(html), first).urls, targets('/list/').slice(0, 1));
});
test('template siblings and ordinary SVG links remain selectable', () => {
  const sibling = validateConfig(discoverySource({ discovery: { link_selectors: ['template + svg a'] } }));
  const html = '<body><template></template><svg><a href="item">Item</a></svg>';
  assert.deepEqual(discover(page(html), sibling).urls, targets('/list/').slice(1));
});
test('active out-of-scope base still rejects pagination and detail links', () => {
  const result = discover(page('<base href="https://example.org/">' + live), config);
  assert.deepEqual(result.urls, []);
  assert.equal(result.stats.excluded_scope, 2);
  assert.equal(result.stats.pagination_rejected, 1);
});
for (const [name, html] of [['invalid base', '<base href="http://[">'], ['ambiguous next', decoy]])
  test('discovery still rejects active ' + name, () => {
    assert.throws(() => discover(page(html + live), config), { code: 'CONTENT_INVALID', stage: 'discovery' });
  });

const items = validateConfig(discoverySource({ extraction: {
  ...source.extraction, item_selector: 'article', empty_selector: '.empty'
} }));
for (const [name, html, rule] of [
  ['field', '<template><h1>Draft</h1></template><h1>Live</h1>', config],
  ['text', '<h1>Li<template>Draft</template>ve</h1>', config],
  ['item', '<template><article><h1>Draft</h1></article></template><article><h1>Live</h1></article>', items],
]) test('extraction ignores template content in ' + name, () => {
  assert.deepEqual(extract(page(html), rule, id).map(r => r.payload.title), ['Live']);
});
for (const [name, html, rule] of [
  ['empty marker', '<i class="empty"></i>', items],
  ['required field', '<h1>Draft</h1>', config],
]) test('a template cannot supply a missing ' + name, () => {
  assert.throws(() => extract(page('<template>' + html + '</template>'), rule, id),
    { code: 'CONTENT_INVALID', stage: 'validation' });
});
for (const html of ['<title>Just a moment</title>', '<form id="challenge-form"></form>'])
  test('challenge detection distinguishes document from template: ' + html, () => {
    assert.equal(isChallenge('<template>' + html + '</template>', 'text/html'), false);
    assert.equal(isChallenge(html, 'text/html'), true);
  });

function revoked() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}
const badOptions = (fn, options) => assert.rejects(fn(id, options),
  { name: 'CollectorError', code: 'CONFIG_INVALID', stage: fn === readRun ? 'storage' : 'export' });
const valid = { data_dir: join(tmpdir(), 'unused-pr21-' + process.pid), format: 'json' };
for (const fn of [readRun, exportRun]) {
  for (const [name, options] of [
    ['null', null], ['revoked options', revoked()],
    ['inherited directory', Object.assign(Object.create({ data_dir: valid.data_dir }), { format: 'json' })],
    ['hidden directory', Object.defineProperty({ format: 'json' }, 'data_dir', { value: valid.data_dir })],
    ['revoked directory', { ...valid, data_dir: revoked() }],
  ]) test(fn.name + ' rejects ' + name + ' before opening storage', () => badOptions(fn, options));
  for (const key of fn === readRun ? ['data_dir'] : ['data_dir', 'format', 'max_bytes', 'signal']) {
    test(fn.name + ' does not evaluate ' + key + ' getters', async () => {
      let calls = 0;
      const options = Object.defineProperty({ ...valid }, key, {
        enumerable: true, get() { calls++; throw new Error('caller exception'); }
      });
      await badOptions(fn, options);
      assert.equal(calls, 0);
    });
  }
}
for (const [name, options] of [
  ['inherited limit', Object.assign(Object.create({ max_bytes: 1 }), valid)],
  ['hidden typo', Object.defineProperty({ ...valid }, 'maxBytes', { value: 1 })],
  ['hidden signal', Object.defineProperty({ ...valid }, 'signal', { value: AbortSignal.abort() })],
  ['revoked signal', { ...valid, signal: revoked() }],
  ['map', Object.assign(new Map(), valid)],
]) test('export rejects ' + name, () => badOptions(exportRun, options));

test('redirect, pause, persisted discovery, resume, inspection, export and cleanup agree', async t => {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-pr21-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/start') return res.writeHead(302, { location: '/list/start' }).end();
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/list/start') return res.end(
      '<template><form id="challenge-form"></form><h1>Draft</h1>' + decoy + '</template>' +
      '<svg><base href="/wrong/"/></svg><base href="book/"><h1>Live</h1>' + live);
    res.end('<h1>' + req.url + '</h1>');
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const seed = origin + ':' + server.address().port + '/start';
  const pause = new AbortController(), events = [];
  const options = { source, data_dir, pause_signal: pause.signal };
  for await (const event of collect({ schema_version: '4', source_id: 'discovery', seed_urls: [seed] }, options)) {
    events.push(event);
    if (event.type === 'record_committed') pause.abort();
  }
  const paused = events.at(-1).data, runId = paused.run_id;
  assert.equal(paused.lifecycle_state, 'paused');
  assert.equal(paused.counts.pending_pages, 2);
  assert.deepEqual(await readRun(runId, options), paused);
  events.push(...await Array.fromAsync(resume(runId, { data_dir })));
  const summary = events.at(-1).data;
  assert.equal(summary.status, 'success');
  assert.equal(summary.counts.records, 3);
  assert.equal(summary.discovery.enqueued, 2);
  assert.deepEqual(hits, ['/start', '/list/start', '/list/book/p2', '/list/book/item']);
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.deepEqual(records.map(r => r.payload.title), ['Live', '/list/book/p2', '/list/book/item']);
  const inherited = Object.create({ data_dir });
  await assert.rejects(readRun(runId, inherited), { code: 'CONFIG_INVALID' });
  await assert.rejects(exportRun(runId, Object.defineProperty({ data_dir, format: 'json' }, 'maxBytes', { value: 1 })),
    { code: 'CONFIG_INVALID' });
  assert.ok(!(await readdir(data_dir)).includes('exports'));
  const args = Object.assign(Object.create(null), { data_dir, format: 'json', signal: undefined });
  const report = await exportRun(runId, args);
  const bytes = await readFile(join(data_dir, report.path));
  assert.deepEqual(JSON.parse(bytes), records);
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal((await exportRun(runId, { ...args, max_bytes: bytes.length })).sha256, report.sha256);
  await assert.rejects(exportRun(runId, { ...args, max_bytes: bytes.length - 1 }), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(exportRun(runId, { ...args, signal: AbortSignal.abort() }), { code: 'CANCELLED' });
  assert.equal((await readdir(join(data_dir, 'exports', runId))).length, 2);
  const plan = await planCleanup({ data_dir, run_ids: [runId], retain_days: 0 });
  assert.equal(plan.entries.find(e => e.run_id === runId).decision, 'candidate');
  assert.deepEqual(await readRun(runId, { data_dir, get source() { throw new Error('unused'); } }), summary);
});
