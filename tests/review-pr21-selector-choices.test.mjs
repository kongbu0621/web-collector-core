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

const opt = (id, attrs = '') => '<option id="' + id + '" ' + attrs + '>' + id + '</option>';
const select = (attrs, text) => '<select ' + attrs + '>' + text + '</select>';
const a = opt('a'), b = opt('b'), marked = opt('a', 'selected') + opt('b', 'selected');

for (const [name, html, expected] of [
  ['plain', select('', a + b), ['a']],
  ['disabled first', select('', opt('d', 'disabled') + b), ['b']],
  ['disabled group', select('', '<optgroup disabled>' + a + '</optgroup><optgroup>' + b + '</optgroup>'), ['b']],
  ['group before direct child', select('', '<optgroup>' + a + '</optgroup>' + b), ['a']],
  ['disabled select', select('disabled', a + b), ['a']],
  ['disabled fieldset', '<fieldset disabled>' + select('', a + b) + '</fieldset>', ['a']],
  ['no eligible default', select('', '<optgroup disabled>' + a + b + '</optgroup>'), []],
  ['disabled explicit', select('', a + opt('b', 'disabled selected="false"')), ['b']],
  ['last explicit', select('', marked), ['b']],
  ['last explicit nested', select('', opt('a', 'selected') + '<optgroup>' + opt('b', 'selected') + '</optgroup>'), ['b']],
  ['multiple', select('multiple="false"', marked), ['a', 'b']],
  ['multiple no default', select('multiple', a + b), []],
  ['listbox', select('size="2"', a + b), []],
  ['listbox explicit', select('size="2"', marked), ['b']],
  ['datalist', '<datalist>' + a + opt('b', 'selected') + '</datalist>', ['b']],
  ['no owner', marked, ['a', 'b']],
  ['foreign names', '<svg><option id="a" selected=""/><foreignObject>' + select('', b) + '</foreignObject></svg>', ['b']],
  ['independent groups', select('', marked) + select('', opt('c') + opt('d')), ['b', 'c']],
  ['template ignored', select('', a + '<template>' + opt('b', 'selected') + '</template>'), ['a']],
]) {
  for (const q of ['option:checked', ':selected'])
    test('selection / ' + name + ' / ' + q, () => assert.deepEqual(keys(html, q), expected));
}

for (const [size, hasDefault] of [
  ['0', true], ['01', true], ['2x', false], ['  +002', false], ['-3', true], ['\u00a02', true],
  ['2147483647', false], ['2147483648', true], ['9999999999999999999999999999', true],
]) test('selection / display size ' + JSON.stringify(size), () => {
  assert.deepEqual(keys(select('size="' + size + '"', a + b), ':checked'), hasDefault ? ['a'] : []);
});

const radio = (id, attrs = '', name = 'x') => '<input id="' + id + '" type="RaDiO" checked name="' + name + '" ' + attrs + '>';
const form = (id, html = '') => '<form id="' + id + '">' + html + '</form>';
const first = radio('a'), last = radio('b'), external = radio('e', 'form="f"');
for (const [name, html, expected] of [
  ['unnamed', radio('a', '', '') + radio('b', '', ''), ['a', 'b']],
  ['missing names', '<input id="a" type=radio checked><input id="b" type=radio checked>', ['a', 'b']],
  ['name case', first + radio('b', '', 'X'), ['a', 'b']],
  ['identical names', first + last, ['b']],
  ['disabled winner', first + radio('b', 'disabled'), ['b']],
  ['unmarked later member', first + '<input id="b" type=radio name="x">', ['a']],
  ['unchecked checkbox', '<input id="a" type="checkbox">', []],
  ['unchecked unnamed radio', '<input id="a" type="radio">', []],
  ['checked on text input', '<input id="a" type="text" checked>', []],
  ['separate forms', form('f', first) + form('g', last), ['a', 'b']],
  ['declared owner', form('f', first) + external + last, ['e', 'b']],
  ['owner overrides ancestor', form('f', first) + form('g', external + last), ['e', 'b']],
  ['unresolved owner', form('f', first + radio('e', 'form="missing"')) + last, ['a', 'b']],
  ['empty owner', form('f', first + radio('e', 'form=""')) + last, ['a', 'b']],
  ['duplicate id', '<span id="f"></span>' + form('f', first) + external + last, ['a', 'b']],
  ['later form', external + form('f') + first, ['e', 'a']],
  ['later member in form', external + form('f', first) + last, ['a', 'b']],
  ['already unchecked', external + first + form('f'), ['a']],
  ['earlier unowned', first + external + form('f', last), ['b']],
  ['same target pending twice', external + radio('a', 'form="f"') + form('f') + last, ['a', 'b']],
  ['checkbox independent', first + '<input type="CheckBox" checked="false" name="x" id="c">' + last, ['c', 'b']],
  ['template ignored', first + '<template>' + last + '</template>', ['a']],
  ['foreign radio', first + '<svg><input type="radio" name="x" id="s" checked=""/></svg>', ['a']],
]) test('radio state / ' + name, () => assert.deepEqual(keys(html, 'input:\\63 hecked'), expected));

test('selection / raw attributes remain available', () => {
  const text = select('', marked) + first + last;
  assert.deepEqual(keys(text, '[selected], [checked]'), ['a', 'b', 'a', 'b']);
  assert.deepEqual(keys(text, ':checked'), ['b', 'b']);
  assert.deepEqual(keys(text, ':selected'), ['b']);
});

for (const type of ['hidden', 'submit', 'reset', 'button', 'image', 'range', 'COLOR']) {
  for (const q of [':required', ':optional']) test('requirement / ' + type + ' is outside ' + q, () => {
    const attr = q === ':required' ? 'required' : '';
    assert.deepEqual(keys('<input id="i" type="' + type + '" ' + attr + '>', q), []);
  });
}

const controls = '<input id="t" required="false" readonly><input id="u" type="unknown">' +
  '<input id="v" type=" hidden " required><input id="w" type="HİDDEN">' +
  '<fieldset disabled><textarea required id="x"></textarea><select id="y"></select></fieldset>' +
  '<svg><input required="" id="foreign"/><textarea id="foreign2"/></svg>';
for (const [q, expected] of [
  [':REQUIRED', ['t', 'v', 'x']], [':optional', ['u', 'w', 'y']], [':disabled:required', ['x']],
  [':disabled:optional', ['y']], ['[required]:not(:required)', ['foreign']],
  [':is(:required,:optional)', ['t', 'u', 'v', 'w', 'x', 'y']],
]) test('requirement / ' + q, () => assert.deepEqual(keys(controls, q), expected));

for (const [text, empty_selector] of [
  [select('size=3', a + b), ':checked'], [select('', opt('d', 'disabled')), ':selected'],
  ['<input type="hidden">', ':optional'], ['<input type="button" required>', ':required'],
]) test('missing results / no implicit marker ' + empty_selector, () => {
  assert.throws(() => read(text, { ...rule, item_selector: 'article', empty_selector }), { code: 'CONTENT_INVALID' });
});

const cards = '<article id="old"><a href="/old">' + first + '</a></article>' +
  '<article id="new"><a href="/new">' + last + '</a></article>';
test('selection / navigation follows only the checked card', () => {
  const q = 'a:has(input:checked)';
  assert.deepEqual(paths(find(cards, { next_selector: q })), ['/new']);
  assert.deepEqual(paths(find(cards, { link_selectors: [q] })), ['/new']);
});
test('selection / two checked groups still conflict', () => {
  assert.throws(() => find(cards + '<a href="/third">' + radio('c', '', 'other') + '</a>',
    { next_selector: 'a:has(:checked)' }), { code: 'CONTENT_INVALID' });
});

const extraction = {
  ...rule, item_selector: 'article', fields: { key, choice: { selector: ':scope input:checked', attribute: 'id' } }
};
const expected = [{ key: 'old', choice: null }, { key: 'new', choice: 'b' }];
test('selection / item fields respect a group across cards', () => {
  assert.deepEqual(read(cards, extraction).map(r => r.payload), expected);
});
test('selection / a deselected required ID invalidates the page', () => {
  assert.throws(() => read(cards, { ...extraction, id_field: 'choice' }), { code: 'CONTENT_INVALID' });
});
test('selection / plugin helper resolves the group across cards', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(cards), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(row => row.payload), expected);
});
