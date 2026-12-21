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
const key = { selector: ':scope', attribute: 'id' };
const rule = { adapter: 'html', fields: { key }, required_fields: ['key'], empty_selector: 'body' };
const read = (text, extraction) => extract(page(text), validateConfig(discoverySource({ extraction })), run);
const keys = (text, item_selector) => read(text, { ...rule, item_selector }).map(row => row.payload.key);
const find = (text, discovery, limits) => discover(page(text), validateConfig(discoverySource({ discovery, limits })));
const paths = result => result.urls.map(u => new URL(u.url).pathname);
const types = ['checkbox', 'radio', 'password', 'file', 'image', 'text', 'button', 'reset', 'submit'];

for (const type of types) {
  const filter = ':' + type;
  const literal = '[type="' + type + '"]';
  const fake = '<a id="draft" href="/draft" type="' + type + '"></a>';
  const real = '<input id="active" type="' + type.toUpperCase() + '">';
  const card = '<article id="row">' + fake + real + '</article>';

  test('control vs raw attribute / ' + filter, () => {
    assert.deepEqual(keys(card, filter), ['active']);
    assert.deepEqual(keys(card, literal), ['draft', 'active']);
    assert.deepEqual(keys(card, 'a' + filter), []);
    assert.deepEqual(keys(card, ':input' + filter), ['active']);
    assert.deepEqual(keys(card, 'a:not(' + filter + ')'), ['draft']);
    assert.deepEqual(keys(card, ':is(a, input)' + filter + ':first'), ['active']);
    assert.deepEqual(keys(card, 'article:has(> ' + filter + ')'), ['row']);
    assert.deepEqual(keys(card, 'article:has(> a' + filter + ')'), []);
  });

  test('false marker and page target / ' + filter, () => {
    const missing = { ...rule, item_selector: 'li', empty_selector: filter };
    assert.throws(() => read(fake, missing), { code: 'CONTENT_INVALID' });
    assert.deepEqual(read(card, missing), []);
    const html = fake + '<a class="next" href="/next">go</a>';
    assert.deepEqual(paths(find(html, { next_selector: 'a' + filter + ', a.next' })), ['/next']);
    assert.deepEqual(paths(find(html, { next_selector: 'a' + literal })), ['/draft']);
    const targets = find(html, { link_selectors: ['a' + filter, 'a.next'] }, { max_links_per_page: 1 });
    assert.deepEqual(paths(targets), ['/next']);
    assert.equal(targets.stats.link_limited, 0);
    assert.equal(targets.stats.invalid_urls, 0);
  });

  test('field identity and attribute value / ' + filter, () => {
    const fields = { key: { selector: 'article > ' + filter, attribute: 'id' },
      raw: { selector: 'a' + literal, attribute: 'type' }, actual: { selector: filter, attribute: 'type' } };
    const [record] = read(card, { ...rule, fields, item_selector: 'article', id_field: 'key' });
    assert.equal(record.source_record_id, 'active');
    assert.deepEqual(record.payload, { key: 'active', raw: type, actual: type.toUpperCase() });
  });

  test('foreign input lookalikes / ' + filter, () => {
    const node = '<input id="foreign" type="' + type + '"/>';
    for (const name of ['svg', 'math']) {
      const html = '<' + name + '>' + node + '</' + name + '>';
      assert.deepEqual(keys(html, filter), []);
      assert.deepEqual(keys(html, literal), ['foreign']);
    }
    assert.deepEqual(keys('<svg><foreignObject>' + real + '</foreignObject></svg>', filter), ['active']);
  });

  test('control type arguments are invalid / ' + filter, () => {
    for (const suffix of ['()', '(x)']) for (const q of [filter + suffix, 'a:first:not(' + filter + suffix + ')'])
      assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector: q } })),
        { code: 'CONFIG_INVALID', stage: 'config' });
  });
}

for (const [type, effective] of [
  [null, 'auto'], ['', 'auto'], ['other', 'auto'], ['image', 'auto'], [' reset ', 'auto'],
  ['button', 'button'], ['BuTToN', 'button'], ['SUBMIT', 'submit'], ['ReSeT', 'reset'],
]) {
  const attr = type === null ? '' : ' type="' + type + '"';
  for (const [extra, automatic] of [
    ['', true], [' disabled', true], [' popovertarget="x"', true], [' command=""', false],
    [' commandfor="x"', false], [' COMMANDFor="" command="toggle"', false],
  ]) test('button state / ' + JSON.stringify(type) + extra, () => {
    const button = '<button id="go"' + attr + extra + '>Go</button>';
    const explicit = effective === 'submit';
    const submit = explicit || (effective === 'auto' && automatic);
    const html = button + '<select>' + button.replace('go', 'direct') + '<div>' +
      button.replace('go', 'nested') + '</div></select>';
    assert.deepEqual(keys(html, ':button'), ['go', 'direct', 'nested']);
    assert.deepEqual(keys(html, ':submit'), explicit ? ['go', 'direct', 'nested'] : submit ? ['go', 'nested'] : []);
    assert.deepEqual(keys(html, ':reset'), effective === 'reset' ? ['go', 'direct', 'nested'] : []);
    assert.deepEqual(keys(html, 'button[type="submit"]'), explicit ? ['go', 'direct', 'nested'] : []);
  });
}

test('text input type distinguishes a missing attribute from empty and unknown values', () => {
  const html = '<input id="missing"><input id="empty" type=""><input id="text" type="TeXt">' +
    '<input id="unknown" type="other"><input id="spaced" type=" text "><textarea id="memo"></textarea>';
  assert.deepEqual(keys(html, ':text'), ['missing', 'text']);
  assert.deepEqual(keys(html, 'input[type=""]'), ['empty']);
  assert.deepEqual(keys(html, 'input:not(:text)'), ['empty', 'unknown', 'spaced']);
  assert.deepEqual(keys(html, ':input'), ['missing', 'empty', 'text', 'unknown', 'spaced', 'memo']);
});

test('input type keywords fold only ASCII and never trim the attribute', () => {
  const html = '<input id="kelvin" type="checKbox"><input id="long" type="ſubmit">' +
    '<input id="space" type="radio "><input id="real" type="&#x52;ADIO" disabled>';
  assert.deepEqual(keys(html, ':checkbox, :submit, :radio'), ['real']);
  assert.deepEqual(keys(html, 'input:radio:disabled'), ['real']);
  assert.deepEqual(keys(html, '[type="checKbox"]'), ['kelvin']);
});

test('foreign buttons retain tag-based filtering without HTML submit or reset state', () => {
  const html = '<svg><button id="s" type="submit"></button></svg><math><button id="m" type="reset"></button></math>';
  assert.deepEqual(keys(html, ':button'), ['s', 'm']);
  assert.deepEqual(keys(html, ':reset, :submit'), []);
});

test('type, checked state and inherited disability are independent', () => {
  const html = '<fieldset disabled><legend><input id="free" type="checkbox" checked></legend>' +
    '<input id="off" type="checkbox" required><button id="send">Send</button></fieldset>' +
    '<input type="radio" name="r" id="old" checked><input type="RADIO" name="r" id="new" checked>';
  assert.deepEqual(keys(html, ':checkbox:enabled:checked'), ['free']);
  assert.deepEqual(keys(html, ':checkbox:disabled:required:not(:checked)'), ['off']);
  assert.deepEqual(keys(html, ':submit:disabled'), ['send']);
  assert.deepEqual(keys(html, ':radio:checked'), ['new']);
  assert.deepEqual(keys(html, ':radio[checked]'), ['old', 'new']);
});

test('an unknown button type does not turn the button into that input type', () => {
  const html = '<button id="go" type="image"></button><img id="img" type="image">' +
    '<input id="input" type="image"><button id="plain" type="checkbox" command></button>';
  assert.deepEqual(keys(html, ':image'), ['input']);
  assert.deepEqual(keys(html, ':checkbox'), []);
  assert.deepEqual(keys(html, ':submit'), ['go']);
  assert.deepEqual(keys(html, '[type=image]'), ['go', 'img', 'input']);
});

test('only links with a matching descendant consume the page budget', () => {
  const html = '<a href="/draft"><i type="radio"></i></a><a href="/active"><input type="RADIO"></a>';
  const q = 'a:has(> :where(:RADIO, :checkbox))';
  const found = find(html, { link_selectors: [q] }, { max_links_per_page: 1 });
  assert.deepEqual(paths(found), ['/active']);
  assert.equal(found.stats.link_limited, 0);
  assert.deepEqual(paths(find(html, { next_selector: q })), ['/active']);
});

const cards = ['a', 'b'].map(id => '<article id="' + id + '"><a type="checkbox" id="bad-' + id +
  '" href="/bad"></a><input type="checkbox" id="ok-' + id + '"><button id="go-' + id + '">Go</button></article>');
const fields = { key: { selector: 'article > :checkbox', attribute: 'id' },
  action: { selector: ':scope > :submit', attribute: 'id' }, raw: { selector: '[type=checkbox]', attribute: 'id' } };
const extraction = { ...rule, fields, item_selector: 'article', id_field: 'key' };
const results = ['a', 'b'].map(id => ({ key: 'ok-' + id, action: 'go-' + id, raw: 'bad-' + id }));

test('mixed type rules stay local when field and card order change', () => {
  assert.deepEqual(read(cards.join(''), extraction).map(r => r.payload), results);
  const reversed = Object.fromEntries(Object.entries(fields).reverse());
  assert.deepEqual(read(cards.toReversed().join(''), { ...extraction, fields: reversed }).map(r => r.payload), results.toReversed());
});

test('type filters and raw attributes agree across built-in and plugin extraction', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(cards.join('')), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(r => r.payload), results);
  assert.deepEqual(parsed.records.map(r => r.id), ['ok-a', 'ok-b']);
});
