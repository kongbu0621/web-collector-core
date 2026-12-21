import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { parsePlugin } from '../dist/adapters/plugin.js';
import { discoverySource } from './discovery-fixture.mjs';
import { moduleCode, pluginSource } from './plugin-fixture.mjs';

const run = '12345678-1234-4234-9234-123456789000';
const url = 'http://127.0.0.1/start';
const page = text => ({ url, media_type: 'text/html', text: '<!doctype html>' + text });
const cards = page('<html id="root"><body id="body"><main id="list">' +
  '<article id="one"><h2 id="A">Book A</h2><a href="/a" id="a">More</a></article><!--split-->' +
  '<article id="two"><h2 id="B">Book B</h2><a href="/b" id="b">More</a></article>' +
  '<a id="end" href="/end">Next</a></main></body></html>');
const key = { selector: ':scope', attribute: 'id' };
const rule = { adapter: 'html', fields: { key }, required_fields: ['key'], empty_selector: 'body' };
const read = (extraction, response = cards) => extract(response, validateConfig(discoverySource({ extraction })), run);

for (const [selector, expected] of [
  [':scope', ['root']], [':SCOPE', ['root']], [':\\73 cope', ['root']], ['html:scope', ['root']],
  [':scope html', []], [':scope > html', []], [':scope > body', ['body']],
  [':scope > body > main', ['list']], [':scope article', ['one', 'two']],
  [':is(:scope) > body', ['body']], [':not(:scope) > body', []],
  [':scope:has(> body)', ['root']], ['html:has(:scope > body)', []],
  ['main:has(main h2)', []], ['article:has(article h2)', []], ['article:has(* > h2)', []],
  ['article:has(:scope > h2)', []], ['article:has(:is(article) h2)', []],
  ['article:has(article h2, + article)', ['one']], ['article:has(> h2)', ['one', 'two']],
  ['main:has(article h2)', ['list']], ['article:has(+ article h2)', ['one']],
  ['article:has(~ a)', ['one', 'two']], [':scope a, article a', ['a', 'b', 'end']],
  [':scope article:first', ['one']], [':scope article:last > h2', ['B']]
]) {
  test('document scope / items / ' + selector, () => {
    assert.deepEqual(read({ ...rule, item_selector: selector }).map(r => r.payload.key), expected);
  });
  test('document scope / empty marker / ' + selector, () => {
    const attempt = () => read({ ...rule, item_selector: 'aside', empty_selector: selector });
    if (expected.length) assert.deepEqual(attempt(), []);
    else assert.throws(attempt, { code: 'CONTENT_INVALID', stage: 'validation' });
  });
}

for (const [selector, expected] of [
  [':scope > body > main > a', ['end']], [':where(:scope) article a', ['a', 'b']],
  [':scope article:has(+ article) a', ['a']], [':scope #end, a#end', ['end']],
  ['article:has(article h2) a', []], ['article:has(:scope > h2) a, #end', ['end']],
  [':not(:scope) > body a', []], [':scope > html a', []]
]) for (const kind of ['next', 'link']) test('document scope / ' + kind + ' / ' + selector, () => {
  const discovery = kind === 'next' ? { next_selector: selector } : { link_selectors: [selector] };
  const attempt = () => discover(cards, validateConfig(discoverySource({ discovery })));
  if (kind === 'next' && expected.length > 1) assert.throws(attempt, { code: 'CONTENT_INVALID', stage: 'discovery' });
  else assert.deepEqual(attempt().urls, expected.map(path => ({ kind, url: new URL(path, url).href })));
});

function fieldRule(selector) {
  return { ...rule, item_selector: 'article', fields: { key, title: { selector, attribute: 'id' } } };
}
for (const [selector, first, second] of [
  [':scope', 'one', 'two'], [' :SCOPE ', 'one', 'two'], ['/*a*/:scope', 'one', 'two'],
  [':scope > h2', 'A', 'B'], [':scope *', 'A', 'B'], [':scope :first-child', 'A', 'B'],
  [':scope article', null, null], [':scope + article', null, null], [':scope ~ article h2', null, null],
  [':scope + a', null, null], ['+ article h2', null, null], ['~ a', null, null],
  [':scope + article, h2', 'A', 'B'], ['h2, :scope', 'A', 'B'], [':scope, h2', 'A', 'B'],
  ['main article h2', 'A', 'B'], [':root h2', 'A', 'B'], ['#one + article h2', null, 'B'],
  [':scope:has(+ article) h2', 'A', null], [':scope:has(~ a) h2', 'A', 'B'],
  [':scope:has(:scope > h2) h2', null, null], [':is(:scope) > h2', 'A', 'B'],
  [':not(:scope) > h2', null, null], [':scope > h2, :scope > a', 'A', 'B'],
  [':scope > *:last', 'a', 'b'], ['> h2', 'A', 'B'], ['h2:first + a', 'a', 'b']
]) test('field scope / ' + selector, () => {
  assert.deepEqual(read(fieldRule(selector)).map(r => r.payload.title), [first, second]);
});

test('field scope / single record keeps document shorthand and resolves child queries from html', () => {
  const fields = { key, title: { selector: ':scope > body > main > article > h2' } };
  assert.deepEqual(read({ adapter: 'html', fields, required_fields: ['title'] })[0].payload,
    { key: null, title: 'Book A' });
});

test('field scope / no borrowing a required identifier from the next card', () => {
  const extraction = { ...fieldRule(':scope + article'), item_selector: '#one', id_field: 'title' };
  assert.throws(() => read(extraction), { code: 'CONTENT_INVALID', stage: 'validation' });
});

test('field scope / nested matching cards remain distinct', () => {
  const nested = page('<article id="outer"><article id="inner"><h2 id="A">A</h2></article></article>');
  const rows = read({ ...fieldRule(':scope article h2'), item_selector: 'article:has(article h2)' }, nested);
  assert.deepEqual(rows.map(r => r.payload), [{ key: 'outer', title: 'A' }]);
});

test('field scope / plugin helper keeps sibling conditions separate from returned values', async t => {
  const extraction = fieldRule(':scope + article h2');
  extraction.fields.own = { selector: ':scope:has(+ article) h2' };
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...cards, status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(row => row.payload), [
    { key: 'one', title: null, own: 'Book A' }, { key: 'two', title: null, own: null }
  ]);
});
