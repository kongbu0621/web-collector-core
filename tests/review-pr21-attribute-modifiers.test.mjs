import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { discover } from '../dist/adapters/discover.js';
import { parsePlugin } from '../dist/adapters/plugin.js';
import { discoverySource } from './discovery-fixture.mjs';
import { moduleCode, pluginSource } from './plugin-fixture.mjs';

const run = '12345678-1234-4234-9234-123456789000';
const page = text => ({ url: 'http://127.0.0.1/start', media_type: 'text/html', text: '<!doctype html>' + text });
const id = { selector: ':scope', attribute: 'id' };
const rule = { adapter: 'html', fields: { id }, required_fields: ['id'], empty_selector: 'body' };
const read = (html, extraction) => extract(page(html), validateConfig(discoverySource({ extraction })), run);
const ids = (html, item_selector) => read(html, { ...rule, item_selector }).map(row => row.payload.id);
const find = (html, discovery) => discover(page(html), validateConfig(discoverySource({ discovery })));
const paths = result => result.urls.map(u => new URL(u.url).pathname);
const links = '<a id="upper" rel="NEXT" data-step="NEXT" href="/upper">A</a>' +
  '<a id="lower" rel="next" data-step="next" href="/lower">B</a>';

for (const [name, value, flag, expected] of [
  ['data-step', 'next', 'i', ['upper', 'lower']], ['rel', 'next', 's', ['lower']],
]) {
  const code = flag.charCodeAt(0).toString(16);
  const upper = flag.toUpperCase().charCodeAt(0).toString(16);
  for (const escaped of ['\\' + flag, '\\' + flag.toUpperCase(), '\\' + code, '\\' + upper,
    '\\0' + upper, '\\0000' + code]) {
    for (const [start, end] of [['next ', ''], ['next/**/', '/**/'], ['"next"', ' '], ["'next' /* ] */ ", '\r\n']]) {
      const q = 'a[' + name + '=' + start + escaped + end + ']';
      test('escaped attribute modifier / ' + JSON.stringify(q), () => {
        assert.deepEqual(ids(links, q), expected);
        assert.deepEqual(ids(links, q), ids(links, 'a[' + name + '=' + value + ' ' + flag + ']'));
        assert.deepEqual(paths(find(links, { link_selectors: [q] })), expected.map(k => '/' + k));
        if (expected.length === 1) assert.deepEqual(paths(find(links, { next_selector: q })), ['/lower']);
        else assert.throws(() => find(links, { next_selector: q }), { code: 'CONTENT_INVALID' });
      });
    }
  }
}

for (const [op, value, word] of [
  ['=', 'next', 'NEXT'], ['~=', 'next', 'one NEXT two'], ['|=', 'next', 'NEXT-page'],
  ['^=', 'next', 'NEXTpage'], ['$=', 'next', 'pageNEXT'], ['*=', 'next', 'oneNEXTtwo'],
]) test('attribute operator / ' + op, () => {
  const html = '<article><a id="hit" data-k="' + word + '"></a></article>';
  const q = '[data-k' + op + value + ' \\69]';
  assert.deepEqual(ids(html, 'article:has(> a' + q + ') > :is(' + q + ')'), ['hit']);
  assert.deepEqual(ids(html, 'a:not(' + q + ')'), []);
  assert.deepEqual(ids(html, 'a[data-k' + op + value + ' \\73]'), []);
});

const letters = ['next', 'NEXT', 'nexti', 'nexts', 'next i', 'next s', 'next]', 'next"', '', 'i', 's'];
const values = letters.map((s, i) => '<a id="v' + i + '" data-x="' + s.replace('"', '&quot;') + '"></a>').join('');
for (const [fragment, indices] of [
  ['next\\69', [2]], ['next\\s', [3]], ['nex\\74 \\69', [2]], ['nex\\74  \\69', [0, 1]],
  ['nex\\000074 \\73', [3]], ['nex\\000074 /**/\\69', [0, 1]], ['nex\\74/**/\\69', [0, 1]],
  ['next\\ \\69', [4]], ['next\\20 \\73', [5]], ['next\\] \\69', [6]],
  ['"next\\""\\69', [7]], ['""\\69', [8]], ['\\69', [9]], ['/**/\\73', [10]],
  ['"next\\69"', [2]], ['"next \\73"', [5]], ['"nex\\\nt"\\49', [0, 1]],
  ["'next'\\69", [0, 1]], ["'NEXT'\\73", [1]], ['  \\6e ext \\69', [0, 1]],
  ['/**/\\6e ext \\73', [0]], [' /* value */ "next"\\49', [0, 1]],
  ['next\t\\49', [0, 1]], ['next\f\\69', [0, 1]], ['next\r\\69', [0, 1]],
]) test('value versus modifier / ' + JSON.stringify(fragment), () => {
  assert.deepEqual(ids(values, 'a[data-x=' + fragment + ']'), indices.map(i => 'v' + i));
});

test('a modifier applies only to its own attribute and does not change raw fields or names', () => {
  const text = '<article><svg><a id="case" viewBox="AxÄ"></a></svg></article>';
  const q = 'a[viewBox="axÄ"\\69][id=case \\73]';
  assert.deepEqual(ids(text, q), ['case']);
  assert.deepEqual(ids(text, q.replace('viewBox', 'viewbox')), []);
  assert.deepEqual(ids(text, q.replace('Ä', 'ä')), []);
  const fields = { id: { selector: q, attribute: 'viewBox' } };
  assert.equal(read(text, { ...rule, item_selector: 'article', fields })[0].payload.id, 'AxÄ');
  assert.deepEqual(ids(links, '[rel=next \\73][data-step=NEXT \\69]'), ['lower']);
  assert.deepEqual(ids(links, '[rel=next \\73], [data-step=NEXT]'), ['upper', 'lower']);
});

test('empty result markers and fallback selectors use the same comparison', () => {
  const html = links.split('</a>')[0] + '</a>';
  const missing = { ...rule, item_selector: 'article', empty_selector: 'a[data-step=next \\69]' };
  assert.deepEqual(read(html, missing), []);
  assert.throws(() => read(html, { ...missing, empty_selector: 'a[rel=next \\73]' }), { code: 'CONTENT_INVALID' });
  assert.deepEqual(ids(links, 'a[data-step=next \\69]:first'), ['upper']);
  assert.deepEqual(ids(links, 'a:first:not([rel=next \\73])'), ['upper']);
});

for (const flag of ['\\x', '\\6', '\\0', '\\69s', '\\69\\73', '\\69 i', 's\\69', '\\69a',
  '\\0000690', '\\69/**/s', '\\69\\ ', '\\110000', '\\d800', '\\\n', '\\']) {
  test('invalid modifier / ' + JSON.stringify(flag), () => {
    for (const value of ['next ', '"next"', 'next/**/']) {
      const q = 'a:first:not([rel=' + value + flag + '])';
      assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector: q } })),
        { code: 'CONFIG_INVALID', stage: 'config' });
    }
  });
}

test('plugin and built-in extraction preserve identical IDs in each item', async t => {
  const html = ['1', '2'].map(n => '<article>' + links.replaceAll('upper', 'upper' + n)
    .replaceAll('lower', 'lower' + n) + '</article>').join('');
  const fields = { id: { selector: 'article > a[data-step=next \\69]', attribute: 'id' },
    next: { selector: ':scope > a[rel="next"\\73]', attribute: 'href' } };
  const extraction = { ...rule, item_selector: 'article', fields, id_field: 'id' };
  const expected = ['1', '2'].map(n => ({ id: 'upper' + n, next: '/lower' + n }));
  assert.deepEqual(read(html, extraction).map(r => r.payload), expected);
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(html), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(r => r.payload), expected);
  assert.deepEqual(parsed.records.map(r => r.id), ['upper1', 'upper2']);
});
