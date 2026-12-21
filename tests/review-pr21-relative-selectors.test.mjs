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

const first = '<article id="a"><a id="one" href="/one"><span class="live">One</span></a></article>';
const last = '<article id="b"><a id="two" href="/two"><i>Two</i></a></article>';
const gap = '\n<!-- ignored --> text ';
const listing = '<section class="catalog">' + first + gap + last + '<p class="end">End</p></section>';
const both = ['a', 'b'];

for (const [condition, expected] of [
  ['> :is(body a)', both], ['> :not(body a)', []], ['> :where(body a)', both],
  ['> :matches(body a)', both], ['> a:is(.catalog a)', both], ['> a:not(.catalog a)', []],
  ['> :is(:scope a)', both], ['> :is(:scope > a)', []], [':scope > a', []],
  [':is(body span)', ['a']], [':is(body span), + .miss', ['a']], ['+ .miss, :is(body span)', ['a']],
  [':where(.catalog span), ~ .miss', ['a']], ['a:not(body a), + .miss', []],
  ['> :is(.missing, .catalog a) > span', ['a']], [':is(.catalog a) span', ['a']],
  ['a:is(body a) .live', ['a']], ['a:where(body a) .live', ['a']], ['a:not(body a) span', []],
  ['+ article:is(body article)', ['a']], ['+ :is(.catalog article) span', []],
  ['+ article > :is(body a)', ['a']], ['+ article :not(body a):is(a)', []],
  ['~ :is(.catalog p)', both], ['+ :where(.catalog p)', ['b']], ['~ article:where(.catalog article) i', ['a']],
  ['~ :is(body article) > a > i', ['a']], ['.live, + :is(body p)', both],
  ['> :not(:is(.catalog a, .missing))', []], ['> a:where(:not(.miss)):is(body a)', both],
  ['> a:is(body a):not(.miss)', both], ['> a:not(:where(body a))', []],
  ['article a', []], ['article > a', []], ['> a > span', ['a']], ['> a i', ['b']],
  ['a + i', []], ['+ article + p', ['a']], ['~ p', both], ['+ p', ['b']],
  ['+ .miss, .end', []], ['> a .missing, + article > a .live', []],
  ['> a:link', both], ['> a[href="/one"]:is(.catalog a)', ['a']],
  ['> a:contains("One")', ['a']], ['> a:icontains("TWO")', ['b']],
]) test('relative :has / ' + condition, () => assert.deepEqual(keys(listing, 'article:has(' + condition + ')'), expected));

test('relative :has / nested logical filters preserve the outer negation', () => {
  assert.deepEqual(keys(listing, 'article:not(:has(:is(.catalog span), + .miss))'), ['b']);
  assert.deepEqual(keys(listing, 'article:is(:has(:where(.catalog span), + .miss))'), ['a']);
});

for (const [selector, targets] of [
  ['a:has(> :is(.catalog span))', ['/one']], ['a:has(> :where(.catalog i))', ['/two']],
  ['a:has(> :not(body span))', ['/two']], ['a:has(> :not(body i))', ['/one']],
  ['a:has(:is(.catalog .live), + .miss)', ['/one']], ['a:has(+ .miss, :is(.catalog .live))', ['/one']],
  ['a:has(:where(.catalog .live), ~ .miss)', ['/one']], ['a:has(> :is(body .missing))', []],
]) test('relative navigation / ' + selector, () => {
  assert.deepEqual(paths(find(listing, { link_selectors: [selector] })), targets);
  assert.deepEqual(paths(find(listing, { next_selector: selector })), targets);
});

test('relative navigation / distinguish ambiguous targets from a missing link', () => {
  const selector = 'a:has(> :is(.catalog span, .catalog i))';
  assert.deepEqual(paths(find(listing, { link_selectors: [selector] })), ['/one', '/two']);
  assert.throws(() => find(listing, { next_selector: selector }), { code: 'CONTENT_INVALID' });
});

test('relative marker / do not accept a missing marker through negated ancestry', () => {
  assert.throws(() => read(listing, { ...rule, item_selector: '.missing', empty_selector: 'article:has(> :not(body a))' }),
    { code: 'CONTENT_INVALID' });
});
test('relative marker / a real match allows a valid empty page', () => {
  assert.deepEqual(read(listing, { ...rule, item_selector: '.missing', empty_selector: 'article:has(> :is(body a))' }), []);
});

const extraction = { ...rule, item_selector: 'article', fields: {
  key, direct: { selector: 'a:has(> :is(.catalog .live))' },
  nested: { selector: 'a:has(> :is(:scope > a > span))' },
  negative: { selector: 'a:has(> :not(.catalog .live))' },
} };
const expected = [{ key: 'a', direct: 'One', nested: 'One', negative: null },
  { key: 'b', direct: null, nested: null, negative: 'Two' }];
test('relative fields / strict item boundaries', () => {
  assert.deepEqual(read(listing, extraction).map(r => r.payload), expected);
});
test('relative fields / plugin and built-in extraction agree', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(listing), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(row => row.payload), expected);
});

const rows = '<section id="outer"><section id="inner"><a href="/same"><i>Local</i></a></section></section>';
for (const [selector, values] of [
  ['a:has(> :is(:scope > a > i))', [null, 'Local']],
  ['a:has(> :not(:scope > a > i))', ['Local', null]],
  ['a:has(:where(:scope > section i), + .miss)', ['Local', null]],
  ['a:has(:is(:scope > a i), ~ .miss)', [null, 'Local']],
  ['a:has(:is(:scope > section i))', ['Local', null]],
  ['a:has(> :is(:scope i))', ['Local', 'Local']],
]) test('relative fields / shared descendant / ' + selector, () => {
  const fields = { key, value: { selector } };
  const result = read(rows, { ...rule, item_selector: 'section', fields });
  assert.deepEqual(result.map(r => r.payload.value), values);
});

const deep = '<a id="deep" href="/deep">' + '<span>'.repeat(16000) + '<em>End</em>' +
  '</span>'.repeat(16000) + '</a>' + gap + '<p>After</p>';
for (const [q, expected] of [
  ['a:has(em)', ['deep']], ['a:has(> em)', []], ['a:has(.miss)', []],
  ['a:not(:has(.miss))', ['deep']], ['a:has(> span em)', ['deep']], ['a:has(+ p)', ['deep']],
  ['a:has(~ p)', ['deep']], ['a:has(span > em)', ['deep']],
]) test('deep relative query / ' + q, () => assert.deepEqual(keys(deep, q), expected));
test('deep relative query / link and pagination', () => {
  assert.deepEqual(paths(find(deep, { link_selectors: ['a:has(em)'] })), ['/deep']);
  assert.deepEqual(paths(find(deep, { next_selector: 'a:has(em)' })), ['/deep']);
});
test('deep relative query / item field', () => {
  const result = read(deep, { ...rule, item_selector: 'body', fields: { key: { selector: 'a:has(em)' } } });
  assert.equal(result[0].payload.key, 'End');
});

test('relative sibling / cached success and failure stay on the correct side of a match', () => {
  const text = ['x', 'y', 'z', 'm', 'n'].map(id => '<a id="' + id + '"></a>').join(gap);
  assert.deepEqual(keys(text, 'a:has(~ #z)'), ['x', 'y']);
  assert.deepEqual(keys(text, 'a:has(+ #z)'), ['y']);
  assert.deepEqual(keys(text, 'a:has(~ a + #z)'), ['x']);
});
test('relative descendants / one matching subtree does not mark its siblings or itself', () => {
  const text = '<div id="top"><div id="branch"><div id="leaf" class="match"></div></div>' +
    '<div id="empty"><!-- .match --><template><b class="match"></b></template></div></div>';
  assert.deepEqual(keys(text, 'div:has(.match)'), ['top', 'branch']);
  assert.deepEqual(keys(text, 'div:not(:has(.match))'), ['leaf', 'empty']);
  assert.deepEqual(keys(text, 'div:has(> .match)'), ['branch']);
});
test('reverse combinator keeps Cheerio search boundaries', () => {
  assert.deepEqual(keys(listing, 'article:has(< section)'), []);
  assert.deepEqual(keys(listing, 'article:has(a < article)'), []);
  assert.deepEqual(keys(listing, 'article:has(span < a)'), ['a']);
});

for (const q of ['a >', 'a + /**/', 'a ~', 'article <', 'a:has(>)', 'a:has(+)', 'a:has(~)',
  'a:has(> span +)', 'a:has(> span, + article ~)', 'a:has(:is(body b >))',
  'article:not(.miss, a +)', 'a:where(.miss ~)', 'a, article >, div']) {
  test('reject incomplete selector / ' + q, () => {
    const source = discoverySource();
    for (const override of [
      { extraction: { ...rule, item_selector: q } }, { extraction: { ...rule, empty_selector: q } },
      { extraction: { ...rule, fields: { key: { selector: q } } } },
      { discovery: { link_selectors: [q] } }, { discovery: { next_selector: q } },
      { browser: { wait_selector: q } }, { browser: { auth_selector: q } },
      { browser: { challenge_selector: q } }, { browser: { actions: [{ type: 'click', selector: q }] } },
    ]) assert.throws(() => validateConfig({ ...source, ...override }), { code: 'CONFIG_INVALID', stage: 'config' });
  });
}

for (const q of ['a:has(> *)', 'a:has(> span[title=">"])', 'a:has(> span:contains(">"))',
  'a:has(> .mark\\>)', 'a:has(> .mark\\3e )', 'a:has(> span:nth-child(2n+1))', 'a:has(> span:is([title=">"]))'])
  test('complete selector / ' + q, () => {
    assert.deepEqual(keys('<a id="ok"><span title=">" class="mark>">&gt;</span></a>', q), ['ok']);
  });

test('plugin helper rejects an incomplete relative selector', async t => {
  const invalid = { ...extraction, item_selector: 'article:has(>)' };
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(invalid) + ')}');
  await assert.rejects(parsePlugin({ ...page(listing), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal), { code: 'PARSE_ERROR' });
});

const comments = '<section><a id="ok" class="x>" title="A /* gap */ B">' +
  '<span>A /* gap */ B</span></a> \n<!-- gap --><i></i></section>';
for (const q of [
  'section > /* note */ a', 'section >/**/ a', 'section /* note */ a',
  'section /* one */ /* two */ a', 'section > /* one *//**/ a',
  'a:has(> /* note */ span)', 'a:has(+ /* next */ i)', 'a:has(~ /**/ i)',
  'a:has(> /* gap */ :is(body /* doc */ span))', 'a:has(> /*x*/\n span)',
  'a:has(> /*x*/\r\n span)', 'a:has(> /*x*/\tspan)', 'a:has(> /*x*/\fspan)',
  'a[title="A /* gap */ B"]', 'a:contains("A /* gap */ B")', 'a:contains(A /* gap */ B)',
  'a:icontains(a /* GAP */ b)', 'a:has(> /* quote */ span:contains(A /* gap */ B))',
]) test('selector comments / ' + JSON.stringify(q), () => assert.deepEqual(keys(comments, q), ['ok']));
test('escaped combinator before a comment does not swallow descendant whitespace', () => {
  const text = '<div class="x>"><a id="child"></a></div><a class="x>" id="self"></a>';
  assert.deepEqual(keys(text, '.x\\>/**/ a'), ['child']);
  assert.deepEqual(keys(text, '.x\\3e /**/ a'), ['child']);
});
test('a comment after a dangling combinator cannot supply a target', () => {
  for (const q of ['a > /*name*/ ', 'a:has(+ /* label */ )', 'a:has(> span ~ /**/ /**/ )'])
    assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector: q } })), { code: 'CONFIG_INVALID' });
});
