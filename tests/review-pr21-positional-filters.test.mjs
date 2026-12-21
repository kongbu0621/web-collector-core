import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { parsePlugin } from '../dist/adapters/plugin.js';
import { discoverySource } from './discovery-fixture.mjs';
import { moduleCode, pluginSource } from './plugin-fixture.mjs';

const run = '12345678-1234-4234-9234-123456789000';
const page = text => ({ url: 'http://127.0.0.1/start', media_type: 'text/html', text: '<!doctype html>' + text });
const key = { selector: ':scope', attribute: 'id' };
const rule = { adapter: 'html', fields: { key }, required_fields: ['key'], empty_selector: 'body' };
const read = (text, extraction) => extract(page(text), validateConfig(discoverySource({ extraction })), run);
const keys = (text, selector) => read(text, { ...rule, item_selector: selector }).map(r => r.payload.key);
const find = (text, discovery) => discover(page(text), validateConfig(discoverySource({ discovery })));
const paths = result => result.urls.map(u => new URL(u.url).pathname);

const link = (key, cls = 'live', href = key) =>
  '<a id="' + key + '" class="' + cls + '" href="/' + href + '"><b>' + key + '</b></a>';
const gap = ' text <!-- gap --> ';
const ids = ['one', 'two', 'three', 'four'];
const links = ids.map((id, i) => link(id, i % 2 ? 'live' : 'draft')).join(gap);
const first = '<article id="left">' + links + '</article>';
const other = '<article id="right">' + link('only') + '</article>';

for (const [q, expected] of [
  ['a:eq(-4)', [0]], ['a:eq(-3)', [1]], ['a:eq(-1)', [3]], ['a:eq(-5)', []],
  ['a:nth(-4)', [0]], ['a:nth(-1)', [3]], ['a:nth(+1)', [1]], ['a:nth(4)', []],
  ['a:gt(-1)', []], ['a:gt(-2)', [3]], ['a:gt(-4)', [1, 2, 3]], ['a:gt(-5)', [0, 1, 2, 3]],
  ['a:gt(-6)', [0, 1, 2, 3]],
  ['a:lt(-1)', [0, 1, 2]], ['a:lt(-2)', [0, 1]], ['a:lt(-4)', []], ['a:lt(-5)', []],
  ['a:eq(-0)', [0]], ['a:lt(-0)', []], ['a:gt(-0)', [1, 2, 3]],
  ['a:eq( +002 )', [2]], ['a:eq(\t-4\n)', [0]], ['a:gt(1)', [2, 3]], ['a:lt(2)', [0, 1]],
  ['a:eq(99999999999999999999)', []], ['a:lt(-99999999999999999999)', []],
  ['a:gt(-99999999999999999999)', [0, 1, 2, 3]], ['a:even', [0, 2]], ['a:odd', [1, 3]],
  ['a:first', [0]], ['a:last', [3]], ['a:even:last', [2]], ['a:odd:first', [1]],
  ['a:first:eq(-1)', [0]], ['a:last:lt(-1)', []], ['a:eq(-4):gt(-1)', []],
  ['a:odd:not(:eq(-2))', [3]], ['a:gt(0):lt(-1)', [1, 2]], ['a:lt(-1):gt(-2)', [2]],
  ['a:not(:first)', [1, 2, 3]], ['a:not(:eq(-4))', [1, 2, 3]], ['a:not(:lt(-1))', [3]],
  ['a:not(:first,:last)', [1, 2]], ['a:not(:not(:lt(-1)))', [0, 1, 2]],
  ['a:not(.live:eq(-2))', [0, 2, 3]], ['a:not(.draft, :last)', [1]],
  ['a.live:eq(-2)', [1]], ['a:eq(-4).live', []], ['a:eq(-3).live', [1]],
  ['a:first + a', [1]], ['a:first + #three', []], ['a:first + a + a', [2]],
  ['a:first + a:last', [1]], ['a:eq(-3) + a', [2]], ['a:last + a', []],
  ['a:eq(-3) ~ a', [2, 3]], ['a:first.live + a', []], ['a:first.draft + a', [1]],
  ['a:eq(1) + a.live', []], ['a:lt(-1) ~ a', [1, 2, 3]], ['a:even + a', [1, 3]],
  ['a:even + a:eq(-2)', [1]], ['a:first + a ~ a', [2, 3]],
  ['a:eq(-1), a:first, a.live', [0, 1, 3]], ['a:last, a:eq(-1)', [3]],
  ['article > :first', [0]], ['article > :last', [3]], ['article > :eq(-4)', [0]],
  ['article > a:has(> b):lt(-1)', [0, 1, 2]], ['a:has(+ a):eq(-3)', [0]],
  ['a:not(:has(+ a)):eq(-1)', [3]], ['a:nth-child(odd):eq(-2)', [0]],
  ['a:e\\71(-4)', [0]], ['a:EQ(-4)', [0]], ['a:contains("three"):eq(-1)', [2]],
]) test('ordered matches / ' + JSON.stringify(q), () => {
  const wanted = expected.map(i => ids[i]);
  assert.deepEqual(keys(first, q), wanted);
  assert.deepEqual(paths(find(first, { link_selectors: [q] })), wanted.map(id => '/' + id));
});

for (const [q, expected] of [
  ['a:eq(-1)', ['/only']], ['a:nth(-1)', ['/only']], ['a:gt(-1)', []],
  ['a:lt(-1)', []], ['a:gt(-2)', ['/only']], ['a:not(:lt(-1))', ['/only']],
]) test('one candidate / pagination / ' + q, () => {
  assert.deepEqual(paths(find(other, { next_selector: q })), expected);
  assert.deepEqual(paths(find('', { next_selector: q })), []);
});

test('adjacent after a filter cannot manufacture a second page target', () => {
  assert.deepEqual(paths(find(first, { next_selector: 'a:first + a' })), ['/two']);
  assert.deepEqual(paths(find(link('one') + '<i></i>' + link('two') + link('three'),
    { next_selector: 'a:first + a' })), []);
  assert.throws(() => find(first, { next_selector: 'a:lt(-1)' }), { code: 'CONTENT_INVALID' });
});
test('overlapping sibling matches count nodes once, retaining distinct nodes with the same target', () => {
  const html = link('one') + link('two', 'live', 'same') + link('three', 'live', 'same');
  const selector = 'a:lt(-1) ~ a';
  assert.deepEqual(keys(html, selector), ['two', 'three']);
  assert.deepEqual(paths(find(html, { link_selectors: [selector] })), ['/same', '/same']);
  assert.deepEqual(paths(find(html, { next_selector: selector })), ['/same']);
});
test('empty result must have a real match after counting backwards', () => {
  const missing = { ...rule, item_selector: 'p' };
  assert.deepEqual(read(other, { ...missing, empty_selector: 'a:eq(-1)' }), []);
  for (const empty_selector of ['a:gt(-1)', 'a:lt(-1)', 'a:first + a'])
    assert.throws(() => read(other, { ...missing, empty_selector }), { code: 'CONTENT_INVALID' });
});

const fields = { key, last: { selector: 'a:eq(-1)' }, prior: { selector: 'a:lt(-1):last' },
  second: { selector: 'a:first + a' }, scoped: { selector: 'a:has(> :is(:scope a b)):eq(-1)' } };
const extraction = { ...rule, item_selector: 'article', fields };
const results = [
  { key: 'left', last: 'four', prior: 'three', second: 'two', scoped: 'four' },
  { key: 'right', last: 'only', prior: null, second: null, scoped: 'only' },
];
test('field position is reset per item and independent of query order', () => {
  assert.deepEqual(read(first + other, extraction).map(r => r.payload), results);
  const reversed = Object.fromEntries(Object.entries(fields).reverse());
  assert.deepEqual(read(other + first, { ...extraction, fields: reversed }).map(r => r.payload), results.toReversed());
});
test('position and scope over shared descendants depend on the current item', () => {
  const text = '<article id="outer">' + other + link('outside') + '</article>';
  const fields = { key, direct: { selector: ':scope > a:eq(-1)' }, nested: { selector: 'a:has(> :is(:scope > a b)):first' } };
  assert.deepEqual(read(text, { ...extraction, fields }).map(r => r.payload), [
    { key: 'outer', direct: 'outside', nested: 'outside' }, { key: 'right', direct: 'only', nested: 'only' },
  ]);
});
test('the same positional selector can serve as item rule and field', () => {
  const text = '<article id="outer">' + other + '</article>';
  const fields = { key, inside: { selector: 'article:first', attribute: 'id' } };
  assert.deepEqual(read(text, { ...rule, fields, item_selector: 'article:first' }).map(r => r.payload),
    [{ key: 'outer', inside: 'right' }]);
});
test('whole page, scoped fields and separated cards keep the original boundaries', () => {
  const body = first + other;
  const fields = { last: { selector: 'a:eq(-5)' } };
  assert.equal(read(body, { adapter: 'html', fields, required_fields: ['last'] })[0].payload.last, 'one');
  for (const selector of [':scope + article a:first', 'a:last + a', ':scope ~ article a:eq(-1)'])
    assert.throws(() => read(body, { ...rule, item_selector: '#left', fields: { key: { selector } } }),
      { code: 'CONTENT_INVALID' });
});
test('positional filter in a plugin follows built-in item boundaries', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(first + other), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(row => row.payload), results);
});

for (const q of [
  'a:eq', 'a:eq()', 'a:nth( )', 'a:lt()', 'a:gt', 'a:eq(1foo)', 'a:nth(1.2)', 'a:lt(0x10)',
  'a:gt(-1x)', 'a:eq(1e2)', 'a:lt(2 1)', 'a:gt(+ 2)', 'a:eq(--1)', 'a:eq(1\u00a0)', 'a:eq("1")',
  'a:first()', 'a:last(1)', 'a:odd(2)', 'a:even(bad)', 'a:not(:eq(1x))', 'a:eq(0):not(:first())',
  ':root(bad) a', 'a:not(:active(bad))', 'a:hover()', 'a:first:invalid', 'a:lt(0):unknown',
  'a:first:contains', 'a:lt(0):nth-child(2n1)', 'a:first:link(bad)', 'a:first:empty(x)',
  'a:first::before', 'a:first > ns|b', 'a:first > [ns|data]', 'a:first || b',
  'a:is(:first)', 'a:where(:eq(0))', 'a:has(> span:first)', 'a:not(:has(> a:odd))',
]) test('positional preflight / ' + JSON.stringify(q), () => {
  for (const override of [
    { extraction: { ...rule, item_selector: q } }, { extraction: { ...rule, empty_selector: q } },
    { extraction: { ...rule, fields: { key: { selector: q } } } },
    { discovery: { link_selectors: [q] } }, { discovery: { next_selector: q } },
    { browser: { wait_selector: q } }, { browser: { auth_selector: q } },
    { browser: { challenge_selector: q } }, { browser: { actions: [{ type: 'click', selector: q }] } },
  ]) assert.throws(() => validateConfig(discoverySource(override)), { code: 'CONFIG_INVALID', stage: 'config' });
});

test('plugin preflight rejects a malformed index even when the prefix has no candidates', async t => {
  const invalid = { ...extraction, item_selector: 'p:first:eq(1word)' };
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(invalid) + ')}');
  await assert.rejects(parsePlugin({ ...page(first), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal), { code: 'PARSE_ERROR' });
});

const groups = '<main id="list">' + first + gap + other + '</main>';
for (const [q, expected] of [
  ['article:first a:last', ['four']], ['article:last a:eq(-1)', ['only']],
  ['article:first > a:eq(-4)', ['one']], ['article:first + article a:last', ['only']],
  ['article:first.live a', []], ['article:first#left a', ids],
  ['article:even ~ article > a', ['only']], ['a:first.draft ~ a:odd', ['three']],
  ['a:first.live ~ a', []], ['article:first :last', []],
  ['a:first.draft ~ a.live', ['two', 'four']], ['article:first#right a', []],
  ['article:first b:first + b', []], ['article:first a.lost:last ~ a', []],
  ['a:gt(-2), a:first', ['one', 'only']],
]) test('filtered anchor / ' + q, () => {
  const targets = find(groups, { link_selectors: [q] });
  assert.deepEqual(paths(targets), expected.map(id => '/' + id));
  if (q === 'article:first :last') assert.equal(targets.stats.invalid_urls, 1);
});

test('nested positional anchors keep document order and discard overlapping paths', () => {
  const html = '<section id="wrap">' + first + '</section>' + other;
  assert.deepEqual(keys(html, ':is(section, article):lt(2) a'), ids);
  assert.deepEqual(keys(html, ':is(section, article):lt(2) a:eq(-2)'), ['three']);
  assert.deepEqual(keys(html, 'article:lt(2) a:eq(-2)'), ['four']);
});

test('a wide sibling range keeps only elements following its anchor', () => {
  const html = '<main>' + '<a></a>'.repeat(9998) + link('previous') + link('end') + '</main>';
  assert.deepEqual(keys(html, 'a:last ~ a'), []);
  assert.deepEqual(keys(html, 'a:eq(-2) ~ a'), ['end']);
  assert.deepEqual(keys(html, 'a:even ~ a:last'), ['end']);
});

test('deep item and field selections keep a single final descendant', () => {
  const text = '<article id="row">' + '<section>'.repeat(16000) + link('end') + '</section>'.repeat(16000) + '</article>';
  const fields = { key, nested: { selector: 'section:last a:first' }, link: { selector: 'a:eq(-1)' } };
  assert.deepEqual(read(text, { ...rule, fields, item_selector: 'article:eq(-1)' }).map(r => r.payload),
    [{ key: 'row', nested: 'end', link: 'end' }]);
});
