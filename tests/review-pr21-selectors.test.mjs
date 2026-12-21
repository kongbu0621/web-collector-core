import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, collectMany, exportRun, loadAdapterRegistry, readRun, resume, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { discoverySource } from './discovery-fixture.mjs';
import { adapterManifest, moduleCode, pluginSource } from './plugin-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = text => ({ url: origin + '/start', media_type: 'text/html', text });
const items = { adapter: 'html', item_selector: 'article[data-type="<item>"]',
  fields: { title: { selector: ':scope' }, code: { selector: ':scope', attribute: 'data-id' } },
  required_fields: ['title'], id_field: 'code' };
const article = value => '<article data-type="&lt;item&gt;" data-id="' + value + '">Book ' + value + '</article>';
const nav = { next_selector: 'a[title="<Next>"]', link_selectors: ['a[title="<Detail>"]'] };
const links = '<a href="/detail" title="&lt;Detail&gt;">Book</a><a href="/next" title="&lt;Next&gt;">More</a>';
const invalid = { code: 'CONFIG_INVALID', stage: 'config' };
const missing = { code: 'CONTENT_INVALID', stage: 'validation' };

for (const [role, configure] of Object.entries({
  item: s => ({ extraction: { ...items, item_selector: s } }),
  empty: s => ({ extraction: { ...items, empty_selector: s } }),
  field: s => ({ extraction: { ...items, fields: { ...items.fields, extra: { selector: s } } } }),
  next: s => ({ discovery: { next_selector: s } }),
  link: s => ({ discovery: { link_selectors: ['a', s] } }),
  wait: s => ({ browser: { wait_selector: s } }),
  click: s => ({ browser: { actions: [{ type: 'scroll', pixels: 1 }, { type: 'click', selector: s }] } }),
})) {
  for (const [label, selector] of [
    ['markup', '<article>not from the page</article>'],
    ['comment before tag', ' \t/* note */\n <p>'],
    ['blank', ' \r\n\t\f '],
    ['broken CSS containing a tag', 'a[title="<Next>"]['],
    ['link markup', '<a href="/other">']
  ]) test('selector validation / ' + role + ' rejects ' + label, () => {
    assert.throws(() => validateConfig(discoverySource(configure(selector))), invalid);
  });
  test('selector validation / ' + role + ' retains a quoted tag', () => {
    const input = discoverySource(configure(nav.next_selector));
    assert.partialDeepStrictEqual(validateConfig(input), input);
  });
}

for (const [name, selector] of [
  ['literal', items.item_selector],
  ['single quotes', "article[data-type='<item>']"],
  ['universal', '*[data-type="<item>"]'],
  ['list', '.absent, article[data-type="<item>"]'],
  ['negation', 'article:not([data-type="<draft>"])'],
  ['escaped', 'article[data-type="\\3C item\\3E "]'],
  ['prefix', 'article[data-type^="<item>"]'],
  ['contains', 'article[data-type*="<item>"]']
]) test('CSS item / ' + name, () => {
  const cfg = validateConfig(discoverySource({ extraction: { ...items, item_selector: selector } }));
  const text = '<template>' + article('draft') + '</template><article data-type="&lt;draft&gt;">Exclude</article>';
  const rows = extract(page(text + article('A') + article('B')), cfg, id);
  assert.deepEqual(rows.map(r => [r.source_record_id, r.payload.title]), [['A', 'Book A'], ['B', 'Book B']]);
});

test('CSS field reads only the matching descendant in each item', () => {
  const cfg = validateConfig(discoverySource({ extraction: { ...items, item_selector: 'section',
    fields: { ...items.fields, title: { selector: items.item_selector } } } }));
  const text = ['A', 'B'].map(k => '<section data-id="' + k + '">' + article(k) + '</section>').join('');
  assert.deepEqual(extract(page(text), cfg, id).map(r => r.payload.title), ['Book A', 'Book B']);
});

const marker = '<p data-label="&lt;empty&gt;"></p>';
for (const [name, text, empty] of [
  ['present', marker, true], ['absent', '', false],
  ['wrong value', '<p data-label="&lt;other&gt;"></p>', false],
  ['inside template', '<template>' + marker + '</template>', false]
]) test('CSS empty marker / ' + name, () => {
  const cfg = validateConfig(discoverySource({ extraction: { ...items, item_selector: 'article',
    empty_selector: 'p[data-label="<empty>"]' } }));
  if (empty) assert.deepEqual(extract(page(text), cfg, id), []);
  else assert.throws(() => extract(page(text), cfg, id), missing);
});

for (const [label, text, expected] of [
  ['matches', links, [['next', '/next'], ['link', '/detail']]],
  ['absent', '<a href="/skip">Next</a>', []],
  ['template', '<template>' + links + '</template>', []],
  ['detail only', '<a href="/item" title="&lt;Detail&gt;"></a>', [['link', '/item']]]
]) test('CSS discovery / ' + label, () => {
  const result = discover(page(text), validateConfig(discoverySource({ discovery: nav, limits: { max_links_per_page: 2 } })));
  assert.deepEqual(result.urls, expected.map(([kind, path]) => ({ kind, url: origin + path })));
  assert.equal(result.stats.invalid_urls + result.stats.pagination_rejected + result.stats.link_limited, 0);
});

async function fixture(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-selectors-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' }).end(article(req.url) + (req.url === '/start' ? links : ''));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: [origin + ':' + server.address().port + '/start'] };
  return { hits, data_dir, request };
}

for (const mode of ['single', 'batch']) test(mode + ' rejects markup before creating runs or fetching', async t => {
  const { hits, request, data_dir } = await fixture(t);
  const source = discoverySource({ respect_robots_txt: false, discovery: { next_selector: '<a href="/other">' } });
  const stream = mode === 'single' ? collect(request, { source, data_dir }) : collectMany([
    { source: discoverySource({ source_id: 'other' }), request: { ...request, source_id: 'other' } },
    { source, request }
  ], { data_dir });
  await assert.rejects(Array.fromAsync(stream), invalid);
  assert.deepEqual(hits, []);
  assert.deepEqual(await readdir(data_dir), []);
});

for (const valid of [true, false]) test('plugin CSS helper / ' + (valid ? 'literal' : 'markup'), async t => {
  const { hits, request, data_dir } = await fixture(t);
  const rule = valid ? items : { adapter: 'html', item_selector: '<article>Fake</article>',
    fields: { title: { selector: ':scope' } }, required_fields: ['title'] };
  const code = moduleCode('return {api_version:"1",validation:"valid",records:context.extract(' + JSON.stringify(rule) + ')};');
  const adapter_registry = await loadAdapterRegistry(await adapterManifest(join(data_dir, 'plugin'), { code }));
  const events = await Array.fromAsync(collect(request, { data_dir, adapter_registry, source: pluginSource({ respect_robots_txt: false }) }));
  assert.deepEqual(hits, ['/start']);
  const end = events.at(-1).data;
  assert.equal(end.status, valid ? 'success' : 'failed');
  if (!valid) assert.equal(end.errors.PARSE_ERROR, 1);
  assert.deepEqual(events.filter(e => e.type === 'record_committed').map(e => e.data.payload.title), valid ? ['Book /start'] : []);
});

test('paused CSS selection keeps real record IDs and two distinct queued targets through export', async t => {
  const { hits, request, data_dir } = await fixture(t);
  const source = discoverySource({ respect_robots_txt: false, extraction: items, discovery: nav });
  const pause = new AbortController(), events = [];
  for await (const event of collect(request, { source, data_dir, pause_signal: pause.signal })) {
    events.push(event);
    if (event.type === 'page_result') pause.abort();
  }
  const paused = events.at(-1).data;
  assert.equal(paused.lifecycle_state, 'paused');
  assert.equal(paused.counts.pending_pages, 2);
  events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir, source })));
  const end = events.at(-1).data;
  assert.deepEqual(await readRun(paused.run_id, { data_dir }), end);
  assert.equal(end.status, 'success');
  assert.deepEqual(hits, ['/start', '/next', '/detail']);
  const file = await exportRun(paused.run_id, { data_dir, format: 'json' });
  const rows = JSON.parse(await readFile(join(data_dir, file.path), 'utf8'));
  assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
  assert.deepEqual(rows.map(r => r.source_record_id), hits);
});
