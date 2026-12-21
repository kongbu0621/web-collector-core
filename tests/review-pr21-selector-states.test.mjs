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

const meta = '<link id="meta" rel="next" href="/meta">';
const vector = '<svg><a id="vector" xlink:href="/svg"></a></svg>';
for (const pseudo of [':link', ':any-link']) {
  for (const [markup, expected] of [
    [meta, []], ['<a id="x" href="">', ['x']], ['<a id="x" name="top">', []],
    ['<a id="x" xlink:href="/x">', []], ['<area id="x" href="/x">', ['x']],
    ['<div id="x" href="/x"></div>', []], [vector, ['vector']],
    ['<svg><a id="x" href="/x"/></svg>', ['x']], ['<svg><image id="x" href="/x"/></svg>', []],
    ['<svg><area id="x" href="/x"/></svg>', []], ['<svg><g id="x" xlink:href="/x"/></svg>', []],
    ['<svg><foreignObject><a id="x" href="/x"></a></foreignObject></svg>', ['x']],
    ['<math id="x" href="/x"><mi id="y" href="/y">y</mi></math>', ['x', 'y']],
    ['<math><mi id="x" xlink:href="/x">x</mi></math>', []],
  ]) test('link state / ' + pseudo + ' on ' + markup, () => assert.deepEqual(keys(markup, pseudo), expected));

  test('link state / ' + pseudo + ' follows only the SVG link for pagination', () => {
    assert.deepEqual(paths(find(meta + vector, { next_selector: pseudo })), ['/svg']);
  });

  test('link state / ' + pseudo + ' keeps detail links in document order', () => {
    const text = meta + vector + '<area href="/map"><math><mrow href="/m"></mrow></math><a href="/x"></a>';
    assert.deepEqual(paths(find(text, { link_selectors: [pseudo] })), ['/svg', '/map', '/m', '/x']);
  });

  test('link state / ' + pseudo + ' distinguishes empty href from absent href', () => {
    const text = '<svg><a xlink:href="/fallback" href=""/></svg>';
    const { urls, stats } = find(text, { next_selector: pseudo });
    assert.deepEqual(urls, []);
    assert.equal(stats.invalid_urls, 1);
    assert.equal(stats.pagination_rejected, 1);
  });

  test('link state / ' + pseudo + ' preserves ambiguity for distinct targets', () => {
    assert.throws(() => find(vector + '<a href="/other">', { next_selector: pseudo }), { code: 'CONTENT_INVALID' });
  });
}

test('link state / explicit metadata selector still works', () => {
  assert.deepEqual(paths(find(meta + vector, { next_selector: 'link[rel="next"][href]' })), ['/meta']);
});

test('link state / static document has no visited links', () => {
  assert.deepEqual(keys(vector + '<a id="x" href="/x">', ':visited'), []);
  assert.deepEqual(keys(meta + vector, ':is(:\\6c ink, :visited)'), ['vector']);
});

for (const [name, text, enabled, disabled] of [
  ['plain text', '<div id="x" disabled></div>', [], []],
  ['anchor', '<a id="x" href="/x">X</a>', [], []],
  ['non-controls', '<form id="f"><label id="l"><output id="o"></output></label></form>', [], []],
  ['inert and readonly', '<textarea id="t" readonly inert></textarea><button id="b" aria-disabled="true"></button>', ['t', 'b'], []],
  ['boolean presence', '<input id="i" disabled="false"><button id="b" disabled></button>', [], ['i', 'b']],
  ['hidden', '<input id="i" type="hidden"><input id="d" type="hidden" disabled>', ['i'], ['d']],
  ['inherited', '<fieldset id="f" disabled><button id="b"></button><textarea id="t"></textarea></fieldset>', [], ['f', 'b', 't']],
  ['nested fieldset', '<fieldset id="p" disabled><fieldset id="c"><legend><input id="i"></legend></fieldset></fieldset>', [], ['p', 'c', 'i']],
  ['both fieldsets disabled', '<fieldset id="p" disabled><fieldset id="c" disabled><legend><input id="i"></legend></fieldset></fieldset>', [], ['p', 'c', 'i']],
  ['nested exemption', '<fieldset id="p" disabled><legend><fieldset id="c" disabled><legend><input id="i"></legend><input id="o"></fieldset></legend></fieldset>', ['i'], ['p', 'c', 'o']],
  ['first direct legend', '<fieldset id="f" disabled><div><legend><input id="n"></legend></div><!-- gap --><legend><b><input id="i"></b><input id="d" disabled></legend><legend><input id="j"></legend></fieldset>', ['i'], ['f', 'n', 'd', 'j']],
  ['separate legends', '<fieldset id="p" disabled><legend><input id="a"></legend></fieldset><fieldset id="q" disabled><legend><input id="b"></legend></fieldset>', ['a', 'b'], ['p', 'q']],
  ['option group', '<select id="s"><optgroup id="g" disabled><option id="o"></option></optgroup></select>', ['s'], ['g', 'o']],
  ['disabled select', '<select id="s" disabled><optgroup id="g"><option id="o"></option><option id="d" disabled></option></optgroup></select>', ['g', 'o'], ['s', 'd']],
  ['fieldset and options', '<fieldset id="f" disabled><select id="s"><optgroup id="g"><option id="o"></option></optgroup></select></fieldset>', ['g', 'o'], ['f', 's']],
  ['wrapped option', '<optgroup id="g" disabled><span><option id="o"></option></span><datalist><option id="d"></option></datalist></optgroup>', ['d'], ['g', 'o']],
  ['foreign elements', '<svg><input id="i" disabled=""/><button id="b"/><foreignObject><input id="h"></foreignObject></svg>', ['h'], []],
  ['foreign fieldset', '<svg><fieldset disabled=""><foreignObject><input id="h"></foreignObject></fieldset></svg>', ['h'], []],
]) {
  test('control state / enabled / ' + name, () => assert.deepEqual(keys(text, '[id]:enabled'), enabled));
  test('control state / disabled / ' + name, () => assert.deepEqual(keys(text, '[id]:disabled'), disabled));
}

for (const empty_selector of [':enabled', 'a:enabled', ':disabled', ':link', ':any-link']) {
  test('empty page / metadata and placeholders cannot confirm ' + empty_selector, () => {
    const text = meta + '<div disabled></div><a name="top"></a>';
    assert.throws(() => read(text, { ...rule, item_selector: 'article', empty_selector }), { code: 'CONTENT_INVALID' });
  });
}

for (const selector of [':scope()', ':is(:SCOPE(x))', ':\\73 cope(x)', ':visited(1)', 'a:has(+ :visited())',
  ':link(x)', ':any-link(x)', ':enabled()', ':disabled(x)']) {
  test('state syntax / reject arguments to ' + selector, () => {
    assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector: selector } })),
      { code: 'CONFIG_INVALID', stage: 'config' });
  });
}

const card = '<article id="post"><fieldset disabled><input value="draft"></fieldset>' +
  '<input value="live">' + vector + '</article>';
const extraction = {
  ...rule, item_selector: 'article:has(:any-link)', fields: {
    key, live: { selector: ':scope input:ENABLED', attribute: 'value' },
    draft: { selector: 'input:\\64 isabled:not([disabled])', attribute: 'value' }
  }
};
const expected = [{ key: 'post', live: 'live', draft: 'draft' }];

test('control state / HTML fields use the state of each descendant', () => {
  assert.deepEqual(read(card, extraction).map(r => r.payload), expected);
});

test('control state / plugin extraction uses the same link and field predicates', async t => {
  const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
    JSON.stringify(extraction) + ')}');
  const parsed = await parsePlugin({ ...page(card), status: 200, retry_after: null }, validateConfig(pluginSource()),
    { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  assert.deepEqual(parsed.records.map(row => row.payload), expected);
});
