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

const option = (id, attr = '') => '<option id="' + id + '" href="/' + id + '" ' + attr + '>' + id + '</option>';
const a = option('a'), b = option('b'), c = option('c');
const list = text => '<datalist id="list">' + text + '</datalist>';
const menu = (text, attrs = '') => '<select id="menu" ' + attrs + '>' + text + '</select>';
const group = text => '<optgroup disabled>' + text + '</optgroup>';
const card = menu(list(a) + b);
for (const [name, html, expected] of [
  ['suggestions before default', card, ['b']],
  ['suggestions alone', menu(list(a + b)), []],
  ['no enabled default', menu(list(a) + option('b', 'disabled')), []],
  ['default before explicit suggestion', menu(a + list(option('b', 'selected'))), ['a', 'b']],
  ['independent explicit choices', menu(list(option('a', 'selected')) + option('b', 'selected')), ['a', 'b']],
  ['suggestion after default', menu(a + list(b)), ['a']],
  ['multiple', menu(list(a) + b, 'multiple'), []],
  ['list box', menu(list(option('a', 'selected')) + b, 'size="2"'), ['a']],
  ['outer group', menu(group(list(a)) + b), ['b']],
  ['inner group', menu(list(group(a)) + b), ['b']],
  ['disabled sibling group', menu(list(a) + group(b) + c), ['c']],
  ['nested lists', menu(list(list(a) + b) + c), ['c']],
  ['two lists', menu(list(a) + list(b) + c), ['c']],
  ['separator', menu(list(a + '<hr>' + b) + c), ['c']],
  ['case folding', menu('<DataList>' + a + '</DATALIST>' + b), ['b']],
  ['implicit option end', menu(list('<option id="a">A') + b), ['b']],
  ['implicit list end', menu('<datalist>' + a + b), []],
  ['script text', menu(list(a + '<script>"</datalist>"</script>') + b), ['b']],
  ['comment', menu(list(a + '<!-- </datalist> -->' + b) + c), ['c']],
  ['attribute containing markup', menu('<datalist title="</datalist>">' + a + '</datalist>' + b), ['b']],
  ['template', menu(list(a + '<template>' + option('t', 'selected') + '</template>') + b), ['b']],
  ['table cell', '<table><tr><td>' + card + '</td></tr></table>', ['b']],
  ['standalone list', list(a + option('b', 'selected')) + menu(c), ['b', 'c']],
]) {
  for (const q of ['option:checked', ':selected'])
    test('datalist choices / ' + name + ' / ' + q, () => assert.deepEqual(keys(html, q), expected));
}

for (const [q, expected] of [
  ['select > datalist', ['list']], ['datalist option', ['a']], ['select > option', ['b']],
  ['select:has(> datalist)', ['menu']], ['option:enabled', ['a', 'b']],
  ['datalist + option', ['b']], ['option:not(:checked)', ['a']],
]) test('datalist structure / ' + q, () => assert.deepEqual(keys(card, q), expected));

test('datalist structure / option group boundaries', () => {
  const text = menu(group(list(a)) + list(group(b)) + c);
  assert.deepEqual(keys(text, 'option:disabled'), ['b']);
  assert.deepEqual(keys(text, 'option:enabled'), ['a', 'c']);
});

test('datalist structure / closing the inner list leaves the outer option open', () => {
  const text = menu('<option id="a">A' + list(b) + c);
  assert.deepEqual(keys(text, 'option > datalist > option'), ['b']);
  assert.deepEqual(keys(text, 'select > option'), ['a', 'c']);
});

for (const [name, text, q] of [
  ['multiple unclosed lists', menu('<datalist><datalist>' + a) + '<p id="after">OK</p>', 'select + p'],
  ['select end', menu('<datalist>' + a) + '<p id="after">OK</p>', 'select + p'],
  ['next input', '<select><datalist>' + a + '<input id="after">', 'select + input'],
  ['another select', '<select><datalist>' + a + '<select><p id="after">OK</p>', 'select + p'],
  ['table end', '<table><tr><td><select><datalist>' + a + '</td></tr></table><p id="after">OK</p>', 'table + p'],
]) test('datalist structure / ' + name + ' closes unclosed lists', () => {
  assert.deepEqual(keys(text, q), ['after']);
  assert.deepEqual(keys(text, ':checked'), []);
});

test('datalist structure / literal textarea content cannot close its enclosing list', () => {
  const text = menu(list(a + '<textarea>\n&lt;hint&gt;</datalist><option>literal</option></textarea>' + b) + c);
  assert.deepEqual(keys(text, ':checked'), ['c']);
  const extraction = { ...rule, item_selector: 'select', fields: { key: { selector: 'datalist textarea' } } };
  assert.equal(read(text, extraction)[0].payload.key, '<hint></datalist><option>literal</option>');
});

test('datalist structure / a textarea by itself does not end the select', () => {
  const html = menu('<textarea id="note">line</textarea>' + a);
  assert.deepEqual(keys(html, 'select > textarea + option:checked'), ['a']);
});
test('datalist structure / a textarea skips exactly one initial line break', () => {
  const html = menu('<textarea id="note">\nHi</textarea>');
  assert.deepEqual(keys(html, 'textarea:contains("\\a Hi")'), []);
  assert.deepEqual(keys(menu('<textarea id="note">\n\nHi</textarea>'), 'textarea:contains("\\a Hi")'), ['note']);
});
test('datalist structure / a legacy keygen stays inside the list', () => {
  const html = menu(list(a + '<keygen id="key">' + b) + c);
  assert.deepEqual(keys(html, 'datalist > keygen'), ['key']);
  assert.deepEqual(keys(html, ':checked'), ['c']);
});
test('datalist structure / a legacy keygen outside a list preserves the next option', () => {
  assert.deepEqual(keys(menu('<keygen>' + a), 'select > option:checked'), ['a']);
});
test('datalist structure / SVG descendants keep their namespace', () => {
  const html = '<svg><select><datalist id="d"><option id="s" selected=""/></datalist></select></svg>';
  assert.deepEqual(keys(html, 'svg select datalist > option'), ['s']);
  assert.deepEqual(keys(html, ':checked'), []);
  assert.deepEqual(keys(html, 'DATALIST'), []);
});
test('datalist structure / a list outside the menu does not close the menu', () => {
  const text = list(menu(a) + b);
  assert.deepEqual(keys(text, ':checked'), ['a']);
  assert.deepEqual(keys(text, 'datalist > option'), ['b']);
});

const radio = (id, attr = '') => '<input type="radio" id="' + id + '" name="x" href="/' + id + '" checked ' + attr + '>';
const first = radio('one'), last = radio('two'), external = radio('two', 'form="f"');
const start = '<table id="table"><form id="f"><tr><td>';
const end = '</td></tr></form></table>';
const raw = start + first + end + external;
const moved = start + first + '</td></tr>' + last + '</form></table>';
const snapshot = '<table id="table"><form id="f"></form><tbody><tr><td>' + first + '</td></tr></tbody></table>' + external;

for (const [name, text, expected] of [
  ['implicit then explicit', raw, ['two']],
  ['unowned outside', start + first + end + last, ['one', 'two']],
  ['unclosed form', start + first + '</td></tr></table>' + last, ['two']],
  ['closed before second cell', start + first + '</form></td><td>' + last + end, ['one', 'two']],
  ['first explicit empty', start + radio('one', 'form=""') + end + external, ['one', 'two']],
  ['first missing target', start + radio('one', 'form="absent"') + end + last, ['two']],
  ['first explicit owner', start + radio('one', 'form="f"') + end + external, ['two']],
  ['second explicit missing', start + first + radio('two', 'form="unknown"') + end, ['one', 'two']],
  ['two implicit owners', start + first + end + '<form id="g">' + last + '</form>', ['one', 'two']],
  ['anonymous form', start.replace(' id="f"', '') + first + end + last, ['one', 'two']],
  ['fostered input', moved, ['two']],
  ['fostered explicit input', start + first + '</td></tr>' + external + '</form></table>', ['two']],
  ['prior duplicate ID', '<div id="f"></div>' + raw, ['one', 'two']],
  ['template content ignored', '<template><form id="f">' + last + '</form></template>' + raw, ['two']],
  ['no table in script', '<script>"<table><form id=f>"</script>' + first + last, ['two']],
  ['form around table', '<form id="f"><table><tr><td>' + first + '</td></tr></table></form>' + external, ['two']],
  ['serialized form already closed', snapshot, ['one', 'two']],
]) test('table form / ' + name, () => assert.deepEqual(keys(text, 'input:checked'), expected));

test('table form / DOM order and group selection use different orders', () => {
  assert.deepEqual(keys(moved, 'input[checked]'), ['two', 'one']);
  assert.deepEqual(keys(moved, 'input:checked'), ['two']);
  assert.deepEqual(keys(moved, 'td input:not(:checked)'), ['one']);
});
test('table form / implicit association does not invent an attribute or move the element', () => {
  assert.deepEqual(keys(raw, 'input[form]'), ['two']);
  assert.deepEqual(keys(raw, 'form input'), []);
  assert.deepEqual(keys(raw, 'table input'), ['one']);
});

test('table form / IDs on the inputs are unnecessary', () => {
  const text = start + '<INPUT\nTYPE=radio checked name=x value=first>' + end +
    '<INPUT TYPE=radio form=f checked name=x value=last>';
  const extraction = { ...rule, item_selector: 'input:checked', fields: { key: { selector: ':scope', attribute: 'value' } } };
  assert.deepEqual(read(text, extraction).map(r => r.payload.key), ['last']);
});
test('table form / an unchecked input with an ID still shadows a later form', () => {
  assert.deepEqual(keys('<input id="f">' + raw, 'input:checked'), ['one', 'two']);
});
test('table form / an ordinary form keeps ownership outside tables', () => {
  assert.deepEqual(keys('<form id="f">' + first + '</form>' + external, 'input:checked'), ['two']);
});
test('table form / moving a radio preserves the document order of unfiltered links', () => {
  assert.deepEqual(paths(find(moved, { link_selectors: ['input[checked]'] })), ['/two', '/one']);
});
test('table form / implicit assignment does not leak into the next document', () => {
  assert.deepEqual(keys(start + first + '</td></tr></table>', ':checked'), ['one']);
  assert.deepEqual(keys(first + external, ':checked'), ['two']);
});

for (const [q, text, expected] of [
  ['option:checked', card, ['/b']], ['datalist > option', card, ['/a']],
  ['input:checked', raw, ['/two']], ['input:checked', moved, ['/two']],
]) test('form discovery / ' + q + ' in ' + text, () => {
  assert.deepEqual(paths(find(text, { link_selectors: [q] })), expected);
  assert.deepEqual(paths(find(text, { next_selector: q })), expected);
});

test('form discovery / a serialized snapshot with two real choices remains ambiguous', () => {
  assert.throws(() => find(snapshot, { next_selector: 'input:checked' }), { code: 'CONTENT_INVALID' });
});
for (const [text, empty_selector] of [[menu(list(a)), 'option:checked'], [raw, 'td input:checked']])
  test('form marker / no false empty result from ' + empty_selector, () => {
    assert.throws(() => read(text, { ...rule, item_selector: 'missing', empty_selector }), { code: 'CONTENT_INVALID' });
  });

const article = '<article id="post">' + card + raw + '</article>';
const fields = { key, option: { selector: 'option:checked', attribute: 'id' },
  radio: { selector: 'input:checked', attribute: 'id' }, hint: { selector: 'datalist > option' } };
const extraction = { ...rule, item_selector: 'article', fields };
const expected = [{ key: 'post', option: 'b', radio: 'two', hint: 'a' }];
test('form fields / selected and suggested values are independent', () => {
  assert.deepEqual(read(article, extraction).map(r => r.payload), expected);
});
test('form fields / plugin helper preserves both parser relationships', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(article), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(row => row.payload), expected);
});
