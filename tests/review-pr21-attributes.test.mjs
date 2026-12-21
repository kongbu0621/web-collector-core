import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, loadAdapterRegistry, planCleanup, readRun, resume, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { discoverySource } from './discovery-fixture.mjs';
import { adapterManifest, moduleCode, pluginSource } from './plugin-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = html => ({ url: origin + '/list', media_type: 'text/html', text: '<h1>Title</h1>' + html });
function extractValue(html, selector, attribute, extra = {}) {
  const extraction = { adapter: 'html', fields: { title: { selector: 'h1' }, value: { selector, attribute } },
    required_fields: ['title'], ...extra };
  return extract(page(html), validateConfig(discoverySource({ extraction })), id)[0];
}

for (const [label, html, selector, attribute, expected] of [
  ['implicit checkbox', '<input type=checkbox>', 'input', 'value', null],
  ['implicit radio', '<input type=radio checked>', 'input', 'value', null],
  ['implicit option', '<option>Visible label</option>', 'option', 'value', null],
  ['explicit empty value', '<input type=radio value="">', 'input', 'value', ''],
  ['explicit on', '<input type=checkbox value=on>', 'input', 'value', 'on'],
  ['explicit zero', '<option value=0>Label</option>', 'option', 'value', '0'],
  ['entity and whitespace', '<option value=" A&amp;B  ">Label</option>', 'option', 'value', ' A&B  '],
  ['ASCII case', '<span DaTa-Id=ABC></span>', 'span', 'DATA-ID', 'ABC'],
  ['non-ASCII case retained', '<span DATA-Ä=ABC></span>', 'span', 'DATA-Ä', 'ABC'],
  ['no Unicode folding', '<span DATA-Ä=ABC></span>', 'span', 'DATA-ä', null],
  ['own constructor', '<span constructor="own"></span>', 'span', 'constructor', 'own'],
  ['inherited name', '<span></span>', 'span', 'constructor', null],
  ['missing match', '<p>Text</p>', 'b', 'value', null],
  ['document scope', '<div id=tag></div>', ':scope', 'id', null],
  ['text normalization', '<option> A   &amp; B </option>', 'option', 'text', 'A & B'],
  ['foreign viewBox', '<svg viewBox="0 0 1 1"></svg>', 'svg', 'viewBox', '0 0 1 1'],
  ['foreign case', '<svg viewBox="0 0 1 1"></svg>', 'svg', 'viewbox', null],
  ['HTML in SVG', '<svg><foreignObject><input VALUE=abc></foreignObject></svg>', 'input', 'VALUE', 'abc'],
  ['HTML in MathML', '<math><mtext><span title=abc></span></mtext></math>', 'span', 'TITLE', 'abc'],
  ['explicit hidden state', '<div hidden=until-found></div>', 'div', 'hidden', 'until-found'],
  ['bare attribute', '<input disabled>', 'input', 'disabled', ''],
  ['empty boolean', '<input checked="">', 'input', 'checked', ''],
  ['stored spelling', '<option selected="SELECTED">Label</option>', 'option', 'selected', 'SELECTED'],
  ['nonstandard value', '<details open="false"></details>', 'details', 'open', 'false'],
  ['ordinary element', '<div controls="media"></div>', 'div', 'controls', 'media']
]) test('HTML content attribute / ' + label, () => {
  assert.equal(extractValue(html, selector, attribute).payload.value, expected);
});

for (const [html, selector, attribute] of [
  ['<input type=checkbox>', 'input', 'value'], ['<input type=radio>', 'input', 'value'],
  ['<option>Label</option>', 'option', 'value'], ['<option selected>Label</option>', 'option', 'selected'],
  ['<input disabled="">', 'input', 'disabled']
]) for (const [role, rule] of [['required', { required_fields: ['value'] }], ['identity', { id_field: 'value' }]])
  test('HTML ' + role + ' rejects missing or blank ' + attribute + ' / ' + html, () => {
    assert.throws(() => extractValue(html, selector, attribute, rule), { code: 'CONTENT_INVALID', stage: 'validation' });
  });

const anchors = validateConfig(discoverySource({ discovery: { next_selector: '.next', link_selectors: ['.detail'] } }));
for (const [label, attrs, href, xlink, target] of [
  ['href first', 'href="/one" xlink:href="/two"', '/one', '/two', '/one'],
  ['href last', 'xlink:href="/two" href="/one"', '/one', '/two', '/one'],
  ['legacy only', 'xlink:href="/two"', null, '/two', '/two'],
  ['ordinary only', 'href="/one"', '/one', null, '/one'],
  ['empty wins', 'href="" xlink:href="/two"', '', '/two', null],
  ['entity', 'href="/one?a=1&amp;b=2" xlink:href="/two"', '/one?a=1&b=2', '/two', '/one?a=1&b=2']
]) {
  const html = '<svg><a class="next detail" ' + attrs + '>Page</a></svg>';
  test('SVG exact content attributes / ' + label, () => {
    assert.equal(extractValue(html, 'a', 'href').payload.value, href);
    assert.equal(extractValue(html, 'a', 'xlink:href').payload.value, xlink);
  });
  test('SVG pagination and detail links / ' + label, () => {
    const result = discover(page(html), anchors);
    assert.deepEqual(result.urls, target ? ['next', 'link'].map(kind => ({ kind, url: origin + target })) : []);
    assert.equal(result.stats.pagination_rejected, target ? 0 : 1);
    assert.equal(result.stats.invalid_urls, target ? 0 : 2);
  });
}
test('SVG selectors distinguish qualified and unqualified names', () => {
  const text = '<svg><a xlink:href="/legacy"></a><a href="/live"></a></svg>';
  const cfg = validateConfig(discoverySource({ discovery: { next_selector: 'a[href]', link_selectors: ['a[xlink\\:href]'] } }));
  assert.deepEqual(discover(page(text), cfg).urls, [
    { kind: 'next', url: origin + '/live' }, { kind: 'link', url: origin + '/legacy' }
  ]);
});
test('a rejected SVG href cannot fall back to the second attribute', () => {
  const result = discover(page('<svg><a class="next" href="https://example.invalid/" xlink:href="/two"></a></svg>'), anchors);
  assert.deepEqual(result.urls, []);
  assert.equal(result.stats.excluded_scope, 1);
  assert.equal(result.stats.pagination_rejected, 1);
});
test('HTML links have no SVG fallback', () => {
  const result = discover(page('<a class="next" xlink:href="/legacy"></a>'), anchors);
  assert.equal(result.stats.invalid_urls, 1);
  assert.deepEqual(result.urls, []);
});
for (const tag of ['svg', 'math']) test(tag + ' keeps qualified language and title attributes distinct', () => {
  const text = '<' + tag + ' lang="fr" xml:lang="en" title="one" xlink:title="two"></' + tag + '>';
  for (const [attribute, expected] of [['lang', 'fr'], ['xml:lang', 'en'], ['title', 'one'], ['xlink:title', 'two']])
    assert.equal(extractValue(text, tag, attribute).payload.value, expected);
});

async function fixture(t, reply) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-attrs-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' }).end(reply(req.url));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: [origin + ':' + server.address().port + '/list'] };
  return { hits, data_dir, request };
}

async function verify(events, data_dir) {
  const end = events.at(-1).data, runId = end.run_id;
  assert.deepEqual(await readRun(runId, { data_dir }), end);
  const report = await exportRun(runId, { data_dir, format: 'json' });
  const rows = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
  assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
  const plan = await planCleanup({ data_dir, run_ids: [runId], retain_days: 0 });
  assert.equal(plan.entries.find(e => e.run_id === runId).decision, 'candidate');
  return rows;
}

for (const adapter of ['html', 'plugin']) for (const required of [true, false])
  test(adapter + ' option value / ' + (required ? 'no partial page on missing ID' : 'preserve missing value'), async t => {
    const { hits, request, data_dir } = await fixture(t, () =>
      '<select><option value="one">First</option><option>Second</option></select>');
    const rule = { adapter: 'html', item_selector: 'option', fields: {
      title: { selector: ':scope' }, code: { selector: ':scope', attribute: 'value' }
    }, required_fields: ['title'], ...(required ? { id_field: 'code' } : {}) };
    const options = { data_dir, source: discoverySource({ respect_robots_txt: false, extraction: rule }) };
    if (adapter === 'plugin') {
      const code = moduleCode('return {api_version:"1",validation:"valid",records:context.extract(' + JSON.stringify(rule) + ')};');
      options.source = pluginSource({ respect_robots_txt: false });
      options.adapter_registry = await loadAdapterRegistry(await adapterManifest(join(data_dir, 'adapter'), { code }));
    }
    const events = await Array.fromAsync(collect(request, options));
    const end = events.at(-1).data;
    assert.equal(end.status, required ? 'failed' : 'success');
    if (required) assert.equal(end.errors.CONTENT_INVALID, 1);
    assert.deepEqual(hits, ['/list']);
    const rows = await verify(events, data_dir);
    assert.deepEqual(rows.map(r => r.payload.code), required ? [] : ['one', null]);
  });

test('attribute identity, SVG target and explicit empty value survive resume and export', async t => {
  const { hits, request, data_dir } = await fixture(t, url => url === '/list'
    ? '<article DATA-ID="A" hidden="until-found"><input type=checkbox></article>' +
      '<svg><a class="next" href="/two" xlink:href="/wrong">More</a></svg>'
    : '<article data-id="B"><input type=checkbox value=""></article>');
  const source = discoverySource({ respect_robots_txt: false, discovery: { next_selector: '.next' },
    extraction: { adapter: 'html', item_selector: 'article', fields: {
      code: { selector: ':scope', attribute: 'DATA-ID' }, state: { selector: ':scope', attribute: 'hidden' },
      form: { selector: 'input', attribute: 'value' }
    }, required_fields: ['code'], id_field: 'code' } });
  const events = [], pause = new AbortController();
  for await (const e of collect(request, { data_dir, source, pause_signal: pause.signal })) {
    events.push(e);
    if (e.type === 'page_result') pause.abort();
  }
  const paused = events.at(-1).data;
  assert.equal(paused.lifecycle_state, 'paused');
  assert.equal(paused.counts.pending_pages, 1);
  events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir })));
  assert.equal(events.at(-1).data.status, 'success');
  assert.deepEqual(hits, ['/list', '/two']);
  const rows = await verify(events, data_dir);
  assert.deepEqual(rows.map(r => r.source_record_id), ['A', 'B']);
  assert.deepEqual(rows.map(r => r.payload), [
    { code: 'A', state: 'until-found', form: null }, { code: 'B', state: null, form: '' }
  ]);
});
