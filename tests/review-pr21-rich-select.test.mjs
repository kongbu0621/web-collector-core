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

const menu = (s, attr = '') => '<select id="menu" ' + attr + '>' + s + '</select>';
const option = (id, attr = '') => '<option id="' + id + '" href="/' + id + '" ' + attr + '>' +
  '<span id="label-' + id + '"><b id="name-' + id + '">' + id + '</b></span>' +
  '<img id="icon-' + id + '" src="/' + id + '.png"></option>';
const a = option('a'), b = option('b');
const button = '<button id="btn"><selectedcontent id="slot"></selectedcontent></button>';
const wrapped = '<div id="row">' + a + '</div>';
const rich = menu(button + wrapped + b);

for (const [selector, ids] of [
  ['select > div', ['row']], ['select > option', ['b']], ['select > option:checked', []],
  ['select option:checked', ['a']], ['select > div > option:selected', ['a']],
  ['select > button', ['btn']], ['button:enabled > selectedcontent:empty', ['slot']],
  ['button + div', ['row']], ['div + option', ['b']], ['select:has(img)', ['menu']],
  ['select:has(> option:checked)', []], ['option:checked span', ['label-a']],
  ['option:checked > span > b', ['name-a']], ['option:checked img', ['icon-a']],
  ['option:not(:checked) img', ['icon-b']], ['option > span + img', ['icon-a', 'icon-b']],
  ['option:first-child', ['a']], ['select > :nth-child(2)', ['row']],
]) test('rich select structure / ' + selector, () => assert.deepEqual(keys(rich, selector), ids));

for (const [name, content, attrs, expected] of [
  ['default', wrapped + b, '', ['icon-a']],
  ['explicit', wrapped + option('b', 'selected'), '', ['icon-b']],
  ['disabled', '<div>' + option('a', 'disabled') + '</div>' + b, '', ['icon-b']],
  ['group', '<optgroup disabled>' + wrapped + '</optgroup>' + b, '', ['icon-b']],
  ['explicit disabled group', '<optgroup disabled><div>' + option('a', 'selected') + '</div></optgroup>' + b, '', ['icon-a']],
  ['suggestion', '<div><datalist>' + a + '</datalist></div>' + b, '', ['icon-b']],
  ['list box', wrapped + b, 'size=2', []],
  ['two explicit', '<div>' + option('a', 'selected') + '</div>' + option('b', 'selected'), '', ['icon-b']],
  ['multiple', '<div>' + option('a', 'selected') + '</div>' + option('b', 'selected'), 'multiple', ['icon-a', 'icon-b']],
  ['implicit option end', '<option><img id="icon-a">' + b, '', ['icon-a']],
  ['template', '<template><input>' + a + '</template>' + b, '', ['icon-b']],
  ['nested table', '<table><tr><td>Cell</td></tr></table>' + wrapped, '', ['icon-a']],
  ['object scope', '<object><input></object>' + wrapped, '', ['icon-a']],
  ['SVG scope', '<svg><input/><select/></svg>' + wrapped, '', ['icon-a']],
]) {
  for (const q of ['option:checked img', 'option:selected img'])
    test('rich select choices / ' + name + ' / ' + q, () => assert.deepEqual(keys(menu(content, attrs), q), expected));
}

for (const [name, before, after] of [
  ['body', '', ''], ['cell', '<table><tr><td>', '</td></tr></table>'],
  ['caption', '<table><caption>', '</caption></table>'], ['form', '<form>', '</form>'],
  ['foreignObject', '<svg><foreignObject>', '</foreignObject></svg>'],
]) test('select insertion mode / ' + name, () => {
  const html = before + menu('<template><select>' + a + '</select></template>' + button + wrapped) + after;
  assert.deepEqual(keys(html, 'select > div > option:checked img'), ['icon-a']);
  assert.deepEqual(keys(html, 'button selectedcontent'), ['slot']);
  assert.deepEqual(keys(html, 'template *'), []);
});

for (const [name, markup, q, expected] of [
  ['mixed case', '<SeLeCt><DIV>' + a + '</DIV></sElEcT>', 'select div img', ['icon-a']],
  ['group legend', menu('<optgroup><legend id="title">Group</legend>' + a + '</optgroup>'), 'optgroup > legend', ['title']],
  ['new group', menu('<optgroup disabled><option>Old<optgroup>' + b), 'select > optgroup:enabled option:checked img', ['icon-b']],
  ['separator', menu('<optgroup disabled><option>Old<hr id="line">' + b), 'select > hr', ['line']],
  ['separator option', menu('<option>Old<hr id="line">' + b), 'select > hr + option img', ['icon-b']],
  ['disabled group end', menu('<optgroup disabled><option>Old<hr>' + b), 'option:checked img', ['icon-b']],
  ['unclosed div', menu('<div>' + a) + '<p id="after">After</p>', 'select + p', ['after']],
  ['second select', '<select><div>' + a + '<select>' + b, 'select + option img', ['icon-b']],
  ['input', '<select><div>' + a + '<input id="end">' + b, 'select + input + option img', ['icon-b']],
  ['hidden input', '<select><section><input type=hidden id="end">' + b, 'select + input', ['end']],
  ['cell end', '<table><tr><td><select><div>' + a + '</td><td>' + rich + '</td></tr></table>', 'td select div img', ['icon-a', 'icon-a']],
  ['explicit option close', menu('<option><span>A</option>' + b), 'select > option img', ['icon-b']],
  ['nested option', menu('<option id="outer"><span>' + b), 'option > span > option', ['b']],
  ['nested default', menu('<option id="outer"><span>' + b), ':checked', ['outer']],
  ['independent explicit selections', menu('<option id="outer" selected><span>' + option('b', 'selected')),
    'option:checked', ['outer', 'b']],
  ['raw text', menu('<style id="style">a{content:"</select>"}</style>' + wrapped), 'style + div img', ['icon-a']],
  ['textarea', menu('<textarea>\n</select></textarea>' + wrapped), 'textarea + div img', ['icon-a']],
  ['comment', menu('<!-- </select> -->' + wrapped), 'div img', ['icon-a']],
  ['attribute', menu('<div title="</select>">' + a + '</div>'), 'div[title="</select>"] img', ['icon-a']],
  ['group after menu', rich + '<div><hr id="outside"></div>', 'select + div > hr', ['outside']],
  ['standalone list', '<datalist><div>' + a + '</div></datalist>', 'datalist div img', ['icon-a']],
  ['SVG select', '<svg><select><option id="svg" selected=""/></select></svg>' + rich, 'option:checked', ['a']],
  ['table form', rich + '<table><form id="f"><tr><td><input type=radio name=g checked id="x"></td></tr></form></table>' +
    '<input type=radio name=g checked form=f id="y">', 'input:checked', ['y']],
]) test('select parsing / ' + name, () => assert.deepEqual(keys(markup, q), expected));

const nav = '<a href="/draft" id="draft">' + menu(wrapped) + '</a>' +
  '<a href="/active" id="active">' + menu(b) + '</a>';
for (const [selector, expected] of [
  ['select > option', ['/b']], ['select > div option', ['/a']],
  ['a:has(select > option:checked)', ['/active']], ['a:has(div > option:checked)', ['/draft']],
  ['a:has(#icon-a)', ['/draft']], ['a:has(#icon-b)', ['/active']],
]) test('rich select navigation / ' + selector, () => {
  assert.deepEqual(paths(find(nav, { link_selectors: [selector] })), expected);
  assert.deepEqual(paths(find(nav, { next_selector: selector })), expected);
});
test('rich select navigation / keep a link inside the selected option', () => {
  const text = menu('<option><a href="/book">Book</a></option><option><a href="/other">Other</a></option>');
  assert.deepEqual(paths(find(text, { next_selector: 'option:checked a:link' })), ['/book']);
});
test('rich select navigation / never pick the first of two different destinations', () => {
  assert.throws(() => find(nav, { next_selector: 'a:has(option img)' }), { code: 'CONTENT_INVALID' });
});
test('rich select marker / a wrapped option is not a direct empty marker', () => {
  assert.throws(() => read(rich, { ...rule, item_selector: 'missing', empty_selector: 'select > option:checked' }),
    { code: 'CONTENT_INVALID' });
});
test('rich select marker / preserve an explicit marker inside the option', () => {
  assert.deepEqual(read(rich, { ...rule, item_selector: 'missing', empty_selector: 'option:checked > #icon-a' }), []);
});

const articles = '<article>' + rich + '</article><article>' + menu(b) + '</article>';
const extraction = { adapter: 'html', item_selector: 'article', fields: {
  key: { selector: 'option:checked img', attribute: 'src' }, label: { selector: 'option:checked span' },
  wrapper: { selector: 'select > div', attribute: 'id' }, slot: { selector: 'selectedcontent' },
}, required_fields: ['key', 'label'], id_field: 'key' };
const expected = [{ key: '/a.png', label: 'a', wrapper: 'row', slot: '' },
  { key: '/b.png', label: 'b', wrapper: null, slot: null }];
test('rich select fields / keep item boundaries and source IDs', () => {
  const rows = read(articles, extraction);
  assert.deepEqual(rows.map(r => r.payload), expected);
  assert.deepEqual(rows.map(r => r.source_record_id), ['/a.png', '/b.png']);
});
test('rich select fields / plugin helper returns the same attributes and text', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(articles), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(r => r.payload), expected);
});

const nested = (html, depth = 10000) => '<span>'.repeat(depth) + html + '</span>'.repeat(depth);
const deep = nested('Ab<!-- omitted -->C<br>De');
for (const [name, text] of [
  ['ordinary', '<div id="box">' + deep + '</div>'],
  ['selected', menu('<option id="box">' + deep + '</option>')],
]) {
  test('deep text / ' + name + ' / field', () => {
    const rows = read(text + '<p>Outside</p>', { ...rule, item_selector: '#box', fields: { key: { selector: ':scope' } } });
    assert.equal(rows[0].payload.key, 'AbCDe');
  });
  for (const [q, expected] of [
    [':contains("AbC")', ['box']], [':icontains("abc")', ['box']],
    [':contains("abc")', []], [':contains("CDe")', []],
    [':contains("C\\a De")', ['box']], [':icontains("c\\a de")', ['box']],
  ]) test('deep text / ' + name + ' / ' + q, () => assert.deepEqual(keys(text, '#box' + q), expected));
}

test('deep text / document field includes siblings in order', () => {
  const rows = read('Start' + deep + ' <script>S</script><style>T</style><template>hidden</template> End',
    { ...rule, fields: { key: { selector: ':scope' } } });
  assert.equal(rows[0].payload.key, 'StartAbCDe ST End');
});
test('deep text / discovery and next page', () => {
  const html = '<a href="/yes">' + nested('Next') + '</a><a href="/no">Other</a>';
  assert.deepEqual(paths(find(html, { link_selectors: ['a:contains("Next")'] })), ['/yes']);
  assert.deepEqual(paths(find(html, { next_selector: 'a:icontains("NEXT")' })), ['/yes']);
});

const siblings = '<div id="wrap"><p id="first"><b id="inner">A</b></p><p id="last">B</p></div>';
for (const [q, expected] of [
  [':contains("AB")', ['wrap']], [':contains("A")', ['wrap', 'first', 'inner']],
  [':icontains("b")', ['wrap', 'last']], [':contains("")', ['wrap', 'first', 'inner', 'last']],
  [':contains("A"):not(:contains("B"))', ['first', 'inner']],
]) test('text predicate keeps siblings separate / ' + q, () => assert.deepEqual(keys(siblings, '[id]' + q), expected));
test('text predicate preserves whitespace, punctuation and non-ASCII case folding', () => {
  const html = '<div id="box"><span>Ä (A)</span>  <span>B</span></div>';
  assert.deepEqual(keys(html, 'div:icontains("ä (a)  b")'), ['box']);
  assert.deepEqual(keys(html, 'div:contains("Ä (A) B")'), []);
  assert.equal(read(html, { ...rule, item_selector: 'div', fields: { key: { selector: ':scope' } } })[0].payload.key,
    'Ä (A) B');
});
