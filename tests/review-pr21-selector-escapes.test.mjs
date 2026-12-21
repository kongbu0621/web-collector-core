import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../dist/index.js';
import { parsePlugin } from '../dist/adapters/plugin.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { discoverySource } from './discovery-fixture.mjs';
import { moduleCode, pluginSource } from './plugin-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = text => ({ url: origin + '/start', media_type: 'text/html', text: '<!doctype html>' + text });
const rule = { adapter: 'html', fields: { title: { selector: ':scope' } }, required_fields: ['title'], empty_selector: 'body' };
const config = item_selector => validateConfig(discoverySource({ extraction: { ...rule, item_selector } }));
const titles = (text, selector) => extract(page(text), config(selector), id).map(row => row.payload.title);

// The wrong values would still yield plausible records and valid links.
const values = ['�', '��', '😀', '\u{10000}', '\u{10ffff}', '\ud7ff', '\ue000', 'z', '\\0'];
const links = values.map((v, i) => '<a id="x' + v + '" class="x' + v + '" data-x' + v +
  '="yes" href="/' + i + '">row' + i + '</a>').join('');

for (const [label, spelling, index] of [
  ['raw NUL', '\0', 0], ['raw high', '\ud83d', 0], ['raw low', '\ude00', 0],
  ['zero', '\\0', 0], ['six zeros', '\\000000', 0], ['before surrogate', '\\D7FF', 5],
  ['first high', '\\d800', 0], ['last high', '\\dbff', 0], ['first low', '\\dc00', 0],
  ['last low', '\\dfff', 0], ['after surrogate', '\\e000', 6], ['replacement', '\\FFFD', 0],
  ['first supplementary', '\\10000', 3], ['last scalar', '\\10FFFF', 4],
  ['out of range', '\\110000', 0], ['wrap to valid scalar', '\\210000', 0], ['max escape', '\\ffffff', 0],
  ['escaped pair', '\\D83D\\DE00', 1], ['terminated pair', '\\d83d \\de00 ', 1],
  ['mixed raw high', '\ud83d\\de00', 1], ['mixed raw low', '\\d83d\ude00', 1],
  ['literal pair', '😀', 2], ['single escape', '\\1f600', 2], ['escaped slash', '\\\\0', 8],
]) {
  test('CSS scalar / records / ' + label, () => {
    const name = 'x' + spelling;
    for (const selector of ['.' + name, '#' + name, '[data-' + name + ']', '[id="' + name + '"]', '[class=' + name + ']'])
      assert.deepEqual(titles(links, selector), ['row' + index], selector);
  });
  test('CSS scalar / targets / ' + label, () => {
    for (const discovery of [{ next_selector: '.x' + spelling }, { link_selectors: ['a[id="x' + spelling + '"]'] }]) {
      const source = validateConfig(discoverySource({ discovery }));
      assert.deepEqual(discover(page(links), source).urls, [
        { kind: discovery.next_selector ? 'next' : 'link', url: origin + '/' + index }
      ]);
    }
  });
}

test('CSS scalar / trailing slash and escaped slash are distinct', () => {
  assert.deepEqual(titles(links, '.x\\'), ['row0']);
  assert.deepEqual(titles(links, '.x\\\\'), []);
});

test('CSS scalar / invalid escape cannot manufacture an empty-page marker', () => {
  const source = validateConfig(discoverySource({ extraction: { ...rule, item_selector: 'article', empty_selector: '.x\\d83d\\de00' } }));
  assert.throws(() => extract(page('<p class="x😀">Not empty</p>'), source, id), { code: 'CONTENT_INVALID', stage: 'validation' });
  assert.deepEqual(extract(page('<p class="x��"></p>'), source, id), []);
});

const newlines = { LF: '\n', CR: '\r', CRLF: '\r\n', FF: '\f' };
for (const [label, line] of Object.entries(newlines)) {
  const continuation = '\\' + line;
  const html = '<a title="xy">A</a><a title="x&#10;y">B</a><a title="x y">C</a><a title="xa">D</a>';
  for (const quote of ['"', "'"]) test('CSS continuation / ' + label + ' / ' + quote, () => {
    const read = value => titles(html, '[title=' + quote + value + quote + ']');
    assert.deepEqual(read('x' + continuation + 'y'), ['A']);
    assert.deepEqual(read('x' + continuation.repeat(2) + 'y'), ['A']);
    assert.deepEqual(read('\\78' + continuation + ' y'), ['C']);
    assert.deepEqual(read('\\78' + continuation + 'a'), ['D']);
    assert.deepEqual(read('x\\a' + line + 'y'), ['B']);
  });
  test('CSS continuation / quotes and comments / ' + label, () => {
    const text = '<a title="x&quot;/*y">A</a><a title="x&quot;/*&#10;y">B</a>';
    assert.deepEqual(titles(text, '/* "' + line + "' */ a[title=\"x\\\"/*" + continuation + 'y"]'), ['A']);
    assert.deepEqual(titles('<div><i>A</i></div>', 'div' + line + 'i'), ['A']);
  });
  for (const [name, selector] of [
    ['raw', '[title="x' + line + 'y"]'], ['double slash', "[title='x\\\\" + line + "y']"],
    ['unquoted', '[title=x' + continuation + 'y]'], ['identifier', '.x' + continuation + 'y']
  ]) test('CSS invalid newline / ' + label + ' / ' + name, () => {
    assert.throws(() => config(selector), { code: 'CONFIG_INVALID', stage: 'config' });
  });
}

for (const [name, options] of Object.entries({
  field: { extraction: { ...rule, fields: { title: { selector: '[title="x\ny"]' } } } },
  marker: { extraction: { ...rule, empty_selector: '[title="x\ny"]' } },
  next: { discovery: { next_selector: '[title="x\ny"]' } },
  detail: { discovery: { link_selectors: ['a', '[title="x\ny"]'] } },
  wait: { browser: { wait_selector: '[title="x\ny"]' } },
  click: { browser: { actions: [{ type: 'click', selector: '[title="x\ny"]' }] } }
})) test('CSS invalid newline / preflight / ' + name, () => {
  assert.throws(() => validateConfig(discoverySource(options)), { code: 'CONFIG_INVALID', stage: 'config' });
});

function pluginRead(selector, signal) {
  const extraction = { ...rule, item_selector: '.x\\d83d\\de00', fields: { title: { selector } } };
  const text = '<article class="x😀"><b title="ab">Wrong row</b></article>' +
    '<article class="x��"><b title="a&#10;b">Wrong field</b><b title="ab">Book</b></article>';
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  return parsePlugin({ ...page(text), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, signal);
}

test('CSS plugin / escaped pair and continued string choose the same row and field', async t => {
  const parsed = await pluginRead('b[title="a\\\r\nb"]', t.signal);
  assert.deepEqual(parsed.records.map(r => r.payload.title), ['Book']);
});

test('CSS plugin / raw newline is rejected even if the page has that value', async t => {
  await assert.rejects(pluginRead('b[title="a\nb"]', t.signal), { code: 'PARSE_ERROR', stage: 'adapter' });
});
