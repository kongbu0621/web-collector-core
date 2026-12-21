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
const paths = (text, discovery) => discover(page(text), validateConfig(discoverySource({ discovery })))
  .urls.map(u => new URL(u.url).pathname);
const link = id => '<a id="' + id + '" href="/' + id + '">' + id + '</a>';
const ids = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff'];
const links = ids.map(link).join(' text <!-- gap --> ');
const body = '<!-- top --><html id="doc"><head></head><body><article id="row">' + links + '</article></body></html>';
const names = ['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type'];

for (const name of names) {
  for (const arg of ['n', '+n', '1n', 'n + 0', 'N-12', '+/**/n', 'n+1', '0001n-0002', '\\6e', '+/**/\\6e']) {
    const root = 'html:' + name + '(' + arg + ')';
    test('document position / ' + root, () => {
      assert.deepEqual(keys(body, root), ['doc']);
      assert.deepEqual(keys(body, root + ' a'), ids);
      assert.deepEqual(keys(body, 'html:not(:' + name + '(' + arg + ')) a'), []);
      assert.deepEqual(paths(body, { link_selectors: [root + ' a'] }), ids.map(id => '/' + id));
      assert.deepEqual(paths(body, { next_selector: root + ' a:last-child' }), ['/ff']);
      assert.deepEqual(read(body, { ...rule, item_selector: '.absent', empty_selector: root }), []);
      const fields = { key: { selector: root + ' article > a:eq(-1)' } };
      assert.equal(read(body, { ...rule, fields, item_selector: 'article' })[0].payload.key, 'ff');
    });
  }

  for (const [arg, expected] of [
    ['2n-1', [1, 3, 5]], ['2n- 1', [1, 3, 5]], ['+3n/**/ + 2', [2, 5]],
    ['-n + 2', [1, 2]], ['-2n+5', [1, 3, 5]], ['0n+3', [3]], ['-0n+3', [3]], ['0n', []],
    ['-n', []], ['+0003', [3]], ['even', [2, 4, 6]], ['ODD', [1, 3, 5]],
    ['\\6f dd', [1, 3, 5]], ['2\\6e \\2d 1', [1, 3, 5]], ['2n-\\31', [1, 3, 5]],
    ['2n-9007199254740993', [1, 3, 5]], ['-2n+9007199254740993', [1, 3, 5]],
    ['9007199254740992n+2', [2]], ['-9007199254740992n+2', [2]],
  ]) test('element rank / ' + name + '(' + arg + ')', () => {
    const q = 'a:' + name + '(' + arg + ')';
    const wanted = ids.filter((_, i) => expected.includes(name.includes('last') ? ids.length - i : i + 1));
    assert.deepEqual(keys(body, q), wanted);
    assert.deepEqual(paths(body, { link_selectors: [q] }), wanted.map(id => '/' + id));
    assert.deepEqual(keys(body, 'article:has(> ' + q + ')'), wanted.length ? ['row'] : []);
  });

  test('unterminated structural expression / ' + name, () => {
    for (const tail of ['1', '2n + 1', 'odd/**/', 'n + 1]', '2n+1/*']) {
      const next_selector = 'a:' + name + '(' + tail;
      assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector } })),
        { code: 'CONFIG_INVALID', stage: 'config' }, next_selector);
    }
  });

  test('invalid structural tokens / ' + name, () => {
    for (const arg of ['\\31', '\\32n', 'n+\\31', '2n- \\31', '\\2b n', '\\2d 1', 'n\\2b 1',
      'n \\2d 1', '\\20 n', 'n\\20 ', '2/**/n', '+/**/1', '+/**/ n', '-/**/n', 'n-+2', '+odd',
      '1-n', '2n/**/2', '2n 2', 'n+/**/', 'even+1', '1even', '1.2', '2n-1-2']) {
      const q = 'a:' + name + '(' + arg + ')';
      for (const selector of [q, 'a:first:not(' + q + ')', 'article:has(> ' + q + ')']) {
        for (const override of [
          { extraction: { ...rule, item_selector: selector } }, { extraction: { ...rule, empty_selector: selector } },
          { extraction: { ...rule, fields: { key: { selector } } } },
          { discovery: { link_selectors: [selector] } }, { discovery: { next_selector: selector } },
          { browser: { wait_selector: selector } }, { browser: { auth_selector: selector } },
          { browser: { challenge_selector: selector } }, { browser: { actions: [{ type: 'click', selector }] } },
        ]) assert.throws(() => validateConfig(discoverySource(override)), { code: 'CONFIG_INVALID', stage: 'config' }, selector);
      }
    }
  });
}

test('negated root positions cannot fabricate empty results or additional pages', () => {
  const absent = 'html:not(:nth-child(n)) a';
  assert.throws(() => read(body, { ...rule, item_selector: '.absent', empty_selector: absent }), { code: 'CONTENT_INVALID' });
  assert.deepEqual(paths(body, { next_selector: absent + ', a:first-child' }), ['/aa']);
  assert.throws(() => paths(body, { next_selector: 'html:nth-child(n) a' }), { code: 'CONTENT_INVALID' });
});

const cards = [
  '<article id="left">' + link('one') + '<b></b>' + link('two') + link('three') + '</article>',
  '<article id="right"><i></i>' + link('only') + '<b></b></article>',
];
const fields = { key, child: { selector: ':scope > a:nth-child(2)' }, type: { selector: 'a:nth-of-type(2)' },
  previous: { selector: 'a:nth-last-child(2)' }, last: { selector: 'a:nth-last-of-type(1)' },
  first: { selector: 'html:nth-child(n) a:first' }, after: { selector: 'a:nth-of-type(1) + a' } };
const results = [
  { key: 'left', child: null, type: 'two', previous: 'two', last: 'three', first: 'one', after: null },
  { key: 'right', child: 'only', type: null, previous: 'only', last: 'only', first: 'only', after: null },
];
test('sibling positions stay local to each list in both record and query orders', () => {
  for (const reverse of [false, true]) for (const order of [Object.entries(fields), Object.entries(fields).reverse()]) {
    const rows = read((reverse ? cards.toReversed() : cards).join(''), {
      ...rule, item_selector: 'article', fields: Object.fromEntries(order),
    });
    assert.deepEqual(rows.map(row => row.payload), reverse ? results.toReversed() : results);
  }
});

test('structural predicates compose with positional filtering and relative queries', () => {
  const html = cards.join('');
  assert.deepEqual(keys(html, 'a:even:nth-last-of-type(1)'), ['three']);
  assert.deepEqual(keys(html, 'a:nth-last-of-type(1):even'), ['three']);
  assert.deepEqual(keys(html, 'a:even:nth-of-type(2)'), []);
  assert.deepEqual(keys(html, 'a:nth-of-type(2):even'), ['two']);
  assert.deepEqual(keys(html, 'a:nth-of-type(1):has(+ b:nth-child(2))'), ['one']);
  assert.deepEqual(keys(html, 'article:has(> a:nth-last-of-type(2)) > a:last'), ['three']);
  assert.deepEqual(keys(html, 'html:n\\74 h-child(N) a:not(:nth-of-type(2))'), ['one', 'three', 'only']);
  assert.deepEqual(keys(html, 'a:nth-child(3):nth-of-type(2):nth-last-child(2):nth-last-of-type(2)'), ['two']);
});

test('type positions preserve SVG case and count individual siblings', () => {
  const html = '<svg><linearGradient id="one"/><radialGradient id="two"/><linearGradient id="three"/></svg>';
  assert.deepEqual(keys(html, 'linearGradient:nth-of-type(2)'), ['three']);
  assert.deepEqual(keys(html, 'linearGradient:nth-last-of-type(2)'), ['one']);
  assert.deepEqual(keys(html, 'linearGradient:nth-child(2)'), []);
  assert.deepEqual(keys(html, 'lineargradient:nth-of-type(1)'), []);
});

test('large coefficients keep their offset and respect the raw selector length limit', () => {
  const pre = 'a:nth-child(', post = 'n+2)';
  const selector = pre + '9'.repeat(500 - pre.length - post.length) + post;
  assert.deepEqual(keys(body, selector), ['bb']);
  assert.throws(() => validateConfig(discoverySource({ discovery: { next_selector: selector + ' ' } })), { code: 'CONFIG_INVALID' });
  assert.deepEqual(keys(body, 'a:nth-child(2n-' + '9'.repeat(400) + ')'), ['aa', 'cc', 'ee']);
});

test('wide sibling list counts elements and types independently in both directions', () => {
  const html = '<main>' + ('<a></a> <!--gap--> <b></b>').repeat(9999) + link('end') + '</main>';
  assert.deepEqual(keys(html, 'a:nth-child(19999):nth-last-child(1)'), ['end']);
  assert.deepEqual(keys(html, 'a:nth-of-type(10000):nth-last-of-type(1)'), ['end']);
});

test('the plugin shares document positions and rejects a disguised integer', async t => {
  const invoke = item_selector => {
    const code = moduleCode('return {api_version:"1",validation:"valid",links:[],records:context.extract(' +
      JSON.stringify({ ...rule, item_selector, fields }) + ')}');
    return parsePlugin({ ...page(cards.join('')), status: 200, retry_after: null }, validateConfig(pluginSource()),
      { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
  };
  const parsed = await invoke('html:nth-last-of-type(n) article');
  assert.deepEqual(parsed.records.map(row => row.payload), results);
  await assert.rejects(invoke('article:nth-child(\\31)'), { code: 'PARSE_ERROR' });
});
