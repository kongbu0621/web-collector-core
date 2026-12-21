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

const link = (id, text) => '<a href="/' + id + '" id="' + id + '">' + text + '</a>';
const slash = '\\';
const literals = [
  ['"Buy ("', 'Buy (', 'Buy now'], ["'Buy )'", 'Buy )', 'Buy now'],
  ['")("', ')(', '()'], ['"x), a, :not("', 'x), a, :not(', 'other'],
  ['"\\\\41"', '\\41', 'A'], ['"\\5c 41"', '\\41', 'A'], ['"\\00005C 41"', '\\41', 'A'],
  ['"\\\\n"', '\\n', 'n'], ['"C:\\\\Books"', 'C:\\Books', 'C:Books'],
  ['"A\\\\ B"', 'A\\ B', 'A B'], ['"\\\\\\\\41"', '\\\\41', '\\41'],
  ['"a\\\\("', 'a\\(', 'a('], ['"\\\\)"', '\\)', ')'],
  ['"\\\\\\)"', '\\)', ')'], ['"a\\\\,b"', 'a\\,b', 'a,b'],
  ['"A\\29 B"', 'A)B', 'A B'], ['"\\28  A"', '( A', '(A'], ['"A\\41 B"', 'AAB', 'AA B'],
  ['"\\22 B\\22 "', '"B"', 'B'], ["'\\'yes\\''", "'yes'", 'yes'],
  ['"\\\"yes\\\""', '"yes"', 'yes'], ['"\\0000"', '\uFFFD', '0'],
  ['"\\110000 "', '\uFFFD', '0'], ['"\\D83D\\DE00"', '��', '😀'], ['"\\1f600 "', '😀', '�'],
  ['"A\\a B"', 'A<br>B', 'AB'], ['"A\\a  B"', 'A<br> B', 'A<br>B'],
  ['"A /* x) */ B"', 'A /* x) */ B', 'A B'], ['"a[title=]"', 'a[title=]', 'a'],
  ['" /* ( */ "', ' /* ( */ ', '/* ( */'], ['  "Buy ("  ', 'Buy (', 'Buy )'],
  ['"A' + slash + '\r\nB ("', 'AB (', 'A B ('],
  ['"A' + slash + '\fB"', 'AB', 'A B'], ['"A\\41' + slash + '\n B"', 'AA B', 'AAB'],
  ['(a(b)c)', '(a(b)c)', 'a(b)c'], ["don't", "don't", 'dont'],
  ['a\\)b', 'a)b', 'ab'], ['A\\\\B', 'A\\B', 'AB'], ['\\5c 41', '\\41', 'A'],
  ['A /* gap */ B', 'A /* gap */ B', 'A B'], ['  one  ', '  one  ', 'one'],
  ['  one', '  one', ' one'], ['one  ', 'one  ', 'one '], ['  ', '  ', ' '],
  ['\\22 A\\22 ', '"A"', 'A'], ['\\\\n', '\\n', 'n'],
];
for (const [argument, yes, no] of literals) {
  test('text argument / ' + JSON.stringify(argument), () => {
    const text = '<article>' + link('no', no) + link('yes', yes) + '</article>';
    for (const name of ['contains', 'icontains']) {
      const q = 'a:' + name + '(' + argument + ')';
      assert.deepEqual(keys(text, q), ['yes'], q);
      assert.deepEqual(paths(find(text, { next_selector: q })), ['/yes']);
      assert.deepEqual(paths(find(text, { link_selectors: [q] })), ['/yes']);
      const fields = { key: { selector: q, attribute: 'id' } };
      assert.equal(read(text, { ...rule, item_selector: 'article', fields })[0].payload.key, 'yes');
    }
  });
}

const books = '<article id="books">' + link('draft', 'A') + link('active', '\\41') + '</article>';
for (const q of [
  'a:CONTAINS("\\\\41")', 'a:iConTains("\\\\41")', 'a:\\63 ontains("\\\\41")',
  'a:ic\\6f ntains("\\\\41")', 'a:is(:contains("\\\\41"))', 'a:not(:not(:contains("\\\\41")))',
  'a:contains("\\\\41"):not(:contains("A"))', 'a:contains("\\\\41"), .miss',
]) test('nested or escaped text filter / ' + q, () => assert.deepEqual(keys(books, q), ['active']));

test('text filters / escaped quoted input cannot manufacture an empty marker', () => {
  const empty_selector = 'a:contains("\\\\41")';
  const missing = { ...rule, item_selector: 'p', empty_selector };
  assert.throws(() => read(link('draft', 'A'), missing), { code: 'CONTENT_INVALID' });
  assert.deepEqual(read(link('active', '\\41'), missing), []);
});
test('text filters / combine relative branches with text and item scope', () => {
  const text = '<section>' + books + '<article id="other">' + link('other', 'A') + '</article></section>';
  assert.deepEqual(keys(text, 'article:has(> a:contains("\\\\41"))'), ['books']);
  const fields = { key: { selector: 'article:has(> a:is(:scope a):contains("\\\\41"))', attribute: 'id' } };
  assert.equal(read(text, { ...rule, item_selector: 'section', fields })[0].payload.key, 'books');
});
test('text filters / retain empty strings and unquoted nested text', () => {
  for (const clause of ['()', '("")', "('')"]) assert.deepEqual(keys(books, 'a:contains' + clause), ['draft', 'active']);
  assert.deepEqual(keys(link('x', 'Sale (A)'), 'a:icontains(sale (a))'), ['x']);
});

const attrs = '<a id="one" href="/one" data-id="value"></a><a id="two" href="/two" data-id="value/**/"></a>' +
  '<a id="three" href="/three" data-id=""></a>';
for (const q of [
  'a[data-id=value/**/]', 'a[data-id=/**/value]', 'a[data-id/**/=value]', 'a[data-id=VALUE/**/i]',
  'a[data-id="VALUE"/**/i]', 'a[/* ] */ data-id=value]', 'a[data-id=/* " */value/* ) */]',
  'a[data-id=val\\75 e/**/s]', 'a:is([data-id=value/* */])',
]) test('attribute comments / ' + q, () => {
  assert.deepEqual(keys(attrs, q), ['one']);
  assert.deepEqual(paths(find(attrs, { next_selector: q })), ['/one']);
});
test('attribute comments / explicit empty, literal comment, text filter and escaped punctuation', () => {
  assert.deepEqual(keys(attrs, 'a[data-id=/**/""/**/]'), ['three']);
  assert.deepEqual(keys(attrs, 'a[data-id="value/**/"]'), ['two']);
  assert.deepEqual(keys(attrs, 'a[data-id=value\\/\\*\\*\\/]'), ['two']);
  assert.deepEqual(keys('<a id="literal" title=":contains(/**/"></a>', '[title=":contains(/**/"]'), ['literal']);
});

for (const fn of ['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type']) {
  for (const expr of ['/**/odd', 'odd/**/', '2n /**/ + 1', '2n-/**/1', '2n/**/-1', '2n+/* ) */1', '2n/**//**/+1']) {
    test('position comments / ' + fn + ' / ' + expr, () => {
      assert.deepEqual(keys(attrs, 'a:' + fn + '(' + expr + ')'), ['one', 'three']);
    });
  }
}
test('position comments / leading plus, offset and nesting', () => {
  assert.deepEqual(keys(attrs, 'a:nth-child(+/**/n)'), ['one', 'two', 'three']);
  assert.deepEqual(keys(attrs, 'a:nth-child(-n/**/+2)'), ['one', 'two']);
  assert.deepEqual(keys(attrs, 'a:has(+ a:nth-child(2n/**/+1))'), ['two']);
  assert.deepEqual(keys(attrs, 'a:nth-child(2n- 1)'), ['one', 'three']);
});

for (const q of [
  'a:contains(")', "a:icontains(')", 'a:contains("x)', 'a:icontains( "unclosed )',
  'a:contains("abc"junk)', 'a:contains("raw\nline")', 'a:contains(escaped\\\nline)',
  'a:contains("foo\\")', 'a:contains(text\\)', 'a:has(> i:contains("))', 'a:contains((x)',
  'a[data-id=]', 'a[data-id^= ]', 'a[data-id$=/**/]', 'a[data-id*= /* note */ ]',
  'a[data-id=v/**/alue]', 'a[data-id=val/*]', 'a[data-id|/**/=value]',
  'a:nth-child(2n1)', 'a:nth-child(2n 1)', 'a:nth-last-child(n2)', 'a:nth-of-type(n/**/1)',
  'a:nth-last-of-type(2/**/n+1)', 'a:nth-child(o/**/dd)', 'a:nth-child(\u00a01)',
  'a:has(> span:nth-child(2n1))', 'a:where(a:nth-of-type(n 1))',
]) test('invalid selector argument / ' + JSON.stringify(q), () => {
  for (const override of [
    { extraction: { ...rule, item_selector: q } }, { extraction: { ...rule, empty_selector: q } },
    { extraction: { ...rule, fields: { key: { selector: q } } } },
    { discovery: { link_selectors: [q] } }, { discovery: { next_selector: q } },
    { browser: { wait_selector: q } }, { browser: { auth_selector: q } },
    { browser: { challenge_selector: q } }, { browser: { actions: [{ type: 'click', selector: q }] } },
  ]) assert.throws(() => validateConfig(discoverySource(override)), { code: 'CONFIG_INVALID', stage: 'config' });
});

test('plugin helper / text fields, comments and malformed quotes', async t => {
  const invoke = selector => {
    const extraction = { ...rule, item_selector: 'article', fields: { key: { selector, attribute: 'id' } } };
    const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
      JSON.stringify(extraction) + ')}');
    return parsePlugin({ ...page(books), status: 200, retry_after: null }, validateConfig(pluginSource()),
      { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  };
  const parsed = await invoke('a:nth-child(2/**/):contains("\\\\41")');
  assert.equal(parsed.records[0].payload.key, 'active');
  await assert.rejects(invoke('a:contains(")'), { code: 'PARSE_ERROR' });
});

for (const [name, content, quote] of [
  ['escaped backslash', '\\', '"'], ['literal close', ')', "'"], ['escaped quote', '"', '"'],
  ['quote then open', "'(", "'"], ['selector punctuation', '), :has(> a)', '"'],
  ['line separators', '\u2028\u2029', "'"], ['literal comment', ' /* " ) ] */ ', '"'],
  ['astral and slash', '😀\\41', '"'], ['both delimiters', ')"(\')', "'"],
]) test('text spelling / ' + name, () => {
  const encoded = Array.from(content, c => '\\' + c.codePointAt(0).toString(16) + ' ').join('');
  const simple = content.replaceAll('\\', '\\\\').replaceAll(quote, '\\' + quote);
  const text = link('yes', content) + link('other', 'ABC');
  for (const form of [simple, encoded]) {
    assert.deepEqual(keys(text, 'a:contains(' + quote + form + quote + ')'), ['yes']);
  }
});

test('text spelling / selector length is checked before internal escaping', () => {
  const prefix = 'a:contains("', suffix = '")';
  const content = '('.repeat(500 - prefix.length - suffix.length);
  const q = prefix + content + suffix;
  assert.deepEqual(keys(link('yes', content), q), ['yes']);
  assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector: q + ' ' } })), { code: 'CONFIG_INVALID' });
});

test('text spelling / deep descendant and relative conditions', () => {
  const html = link('deep', '<b>'.repeat(10000) + '<span>Buy (</span>' + '</b>'.repeat(10000));
  assert.deepEqual(keys(html, 'a:contains("Buy ("):has(span:icontains("buy ("))'), ['deep']);
});

test('text spelling / changing field order does not mix literal and escaped words', () => {
  const values = { letter: { selector: 'a:contains("\\41")', attribute: 'id' },
    sequence: { selector: 'a:contains("\\\\41")', attribute: 'id' }, key };
  for (const fields of [values, Object.fromEntries(Object.entries(values).reverse())]) {
    assert.deepEqual(read(books, { ...rule, fields, item_selector: 'article' })[0].payload,
      { letter: 'draft', sequence: 'active', key: 'books' });
  }
});
