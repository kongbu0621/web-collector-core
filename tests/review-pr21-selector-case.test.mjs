import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, loadAdapterRegistry, readRun, resume, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { discoverySource } from './discovery-fixture.mjs';
import { adapterManifest, moduleCode, pluginSource } from './plugin-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = text => ({ url: origin + '/start', media_type: 'text/html', text });
const itemRule = { adapter: 'html', fields: { code: { selector: ':scope', attribute: 'data-k' } },
  required_fields: ['code'], id_field: 'code', empty_selector: 'body' };
const markup = '<main><DIV data-k="H" viewBox="HTML" data-Ä="one" data-ä="two"></DIV>' +
  '<input data-k="I" type="radio"><svg data-k="S" viewBox="0 0 8 8" type="IMAGE" id="i,1">' +
  '<linearGradient data-k="A" data-Ä="one">red (one)</linearGradient>' +
  '<linearGradient data-k="B" data-ä="two">blue</linearGradient>' +
  '<foreignObject data-k="F"><DIV data-k="D" data-Ä="three"></DIV></foreignObject></svg>' +
  '<math data-k="M" definitionURL="math"><mtext><DIV data-k="T" data-Ä="four"></DIV></mtext></math>' +
  '<template><svg data-k="draft" viewBox="draft"></svg></template></main>';

for (const [selector, keys] of [
  ['[viewBox]', 'HS'], ['[viewbox]', 'H'], ['[VIEWBOX]', 'H'],
  ['svg[viewBox]', 'S'], ['SVG[viewBox]', ''], ['svg[viewbox]', ''],
  ['svg[view\\42 ox]', 'S'], ['[viewBox="0 0 8 8"]', 'S'], ['[viewBox~="8"]', 'S'],
  ['[data-Ä]', 'HADT'], ['[data-ä]', 'HB'], ['[DATA-Ä]', 'HDT'], ['[data-\\c4 ]', 'HADT'],
  ['[data-Ä="two"]', ''], ['[data-Ä="ONE" i]', 'HA'], ['[data-Ä="ONE" s]', ''],
  ['[data-Ä="one"][data-ä="two"]', 'H'], ['[data-Ä]:not([data-ä])', 'ADT'],
  ['linearGradient', 'AB'], ['lineargradient', ''], ['linear\\47 radient', 'AB'],
  ['foreignObject > DIV[DATA-Ä]', 'D'], ['math mtext DIV[DATA-Ä]', 'T'],
  ['[definitionURL]', 'M'], ['[definitionurl]', ''], ['[definitionURL^=ma]', 'M'],
  ['div[viewBox=HTML], svg[viewBox] > linearGradient', 'HAB'],
  [':is([definitionURL], svg[viewBox])', 'SM'], ['svg:has(> linearGradient[data-Ä])', 'S'],
  ['svg:not(:has(linearGradient[data-Ä]))', ''], ['svg[viewBox] > :where(linearGradient, foreignObject)', 'ABF'],
  ['linearGradient:eq(1)', 'B'], ['linearGradient:first', 'A'], ['linearGradient:nth-child(2n + 1)', 'A'],
  ['[viewBox] > linearGradient:contains("red (one)")', 'A'], ['linearGradient:icontains("BLUE")', 'B'],
  ['#i\\,1[viewBox]', 'S'], ['input[TYPE="RADIO"]', 'I'], ['input[type="RADIO" s]', ''],
  ['svg[type=image]', ''], ['svg[type=image i]', 'S'], ['svg[type=IMAGE]', 'S'],
  ['[DATA-K]', 'HIDT'], ['DIV', 'HDT'], ['[data-k]', 'HISABFDMT']
]) test('case matching / ' + selector, () => {
  const extraction = { ...itemRule, item_selector: selector };
  const rows = extract(page(markup), validateConfig(discoverySource({ extraction })), id);
  assert.deepEqual(rows.map(r => r.source_record_id), [...keys]);
});

for (const [selector, expected] of [['svg[viewBox]', true], ['svg[viewbox]', false],
  ['[data-Ä="one"]', true], ['[data-Ä="two"]', false], ['[definitionURL]', true]]) {
  test('empty marker / ' + selector, () => {
    const extraction = { ...itemRule, item_selector: 'article', empty_selector: selector };
    const run = () => extract(page(markup), validateConfig(discoverySource({ extraction })), id);
    if (expected) assert.deepEqual(run(), []);
    else assert.throws(run, { code: 'CONTENT_INVALID', stage: 'validation' });
  });
}

const links = '<a href="/html" data-Ä="yes"></a><svg viewBox="1">' +
  '<a href="/upper" data-Ä="yes"></a><a href="/lower" data-ä="yes"></a></svg>';
for (const [selector, paths] of [['a[HREF]', ['/html']], ['a[href]', ['/html', '/upper', '/lower']],
  ['a[DATA-Ä]', ['/html']], ['svg[viewBox] a[data-Ä]', ['/upper']], ['svg a[data-ä]', ['/lower']],
  ['a[data-Ä]', ['/html', '/upper']], ['svg[viewbox] a', []]]) {
  for (const kind of ['next', 'link']) test('discovery ' + kind + ' / ' + selector, () => {
    const discovery = kind === 'next' ? { next_selector: selector } : { link_selectors: [selector] };
    const run = () => discover(page(links), validateConfig(discoverySource({ discovery })));
    if (kind === 'next' && paths.length > 1) assert.throws(run, { code: 'CONTENT_INVALID', stage: 'discovery' });
    else assert.deepEqual(run().urls, paths.map(path => ({ url: origin + path, kind })));
  });
}

const rule = { ...itemRule, item_selector: 'article', fields: { ...itemRule.fields,
  title: { selector: ':scope > svg[viewBox] linearGradient[data-Ä]' },
  size: { selector: 'svg[viewBox]', attribute: 'viewBox' }
}, required_fields: ['title', 'size'] };
function row(code) {
  return '<article data-k="' + code + '"><svg viewBox="' + code + '">' +
    '<linearGradient data-ä="1">Wrong</linearGradient>' +
    '<linearGradient data-Ä="1">Book ' + code + '</linearGradient></svg></article>';
}

test('field scope keeps Unicode names separate across repeated items', () => {
  const cfg = validateConfig(discoverySource({ extraction: rule }));
  const records = extract(page(row('A') + row('B')), cfg, id);
  assert.deepEqual(records.map(r => r.payload), ['A', 'B'].map(code => ({ code, title: 'Book ' + code, size: code })));
});

for (const adapter of ['html', 'plugin']) test(adapter + ' mixed document preserves selection on resume and export', async t => {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-case-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' }).end(req.url === '/start' ? row('A') + links : row('B'));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: [origin + ':' + server.address().port + '/start'] };
  const options = { data_dir, source: discoverySource({ respect_robots_txt: false, extraction: rule,
    discovery: { next_selector: 'svg[viewBox] a[data-Ä]' } }) };
  if (adapter === 'plugin') {
    const code = moduleCode('return {api_version:"1",validation:"valid",records:context.extract(' +
      JSON.stringify(rule) + '),links:context.page.url.endsWith("/start")?[{kind:"next",url:"/upper"}]:[]};');
    options.source = pluginSource({ respect_robots_txt: false, discovery: {} });
    options.adapter_registry = await loadAdapterRegistry(await adapterManifest(join(data_dir, 'plugin'), { code }));
  }
  const events = [], pause = new AbortController();
  for await (const e of collect(request, { ...options, pause_signal: pause.signal })) {
    events.push(e);
    if (e.type === 'page_result') pause.abort();
  }
  const before = events.at(-1).data;
  assert.equal(before.lifecycle_state, 'paused');
  assert.equal(before.counts.pending_pages, 1);
  events.push(...await Array.fromAsync(resume(before.run_id, options)));
  const end = events.at(-1).data;
  assert.equal(end.status, 'success');
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
  assert.deepEqual(hits, ['/start', '/upper']);
  const file = await exportRun(end.run_id, { data_dir, format: 'json' });
  const rows = JSON.parse(await readFile(join(data_dir, file.path), 'utf8'));
  assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
  assert.deepEqual(rows.map(r => r.payload.title), ['Book A', 'Book B']);
});
