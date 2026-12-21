import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, loadAdapterRegistry, readRun, resume, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { discoverySource } from './discovery-fixture.mjs';
import { adapterManifest, moduleCode, pluginSource } from './plugin-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = text => ({ url: origin + '/start', media_type: 'text/html', text: '<!doctype html>' + text });
const rule = { adapter: 'html', fields: { title: { selector: ':scope' } }, required_fields: ['title'], empty_selector: 'body' };
function titles(html, item_selector) {
  const source = validateConfig(discoverySource({ extraction: { ...rule, item_selector } }));
  return extract(page(html), source, id).map(r => r.payload.title);
}

for (const [label, separator, splits] of [
  ['space', ' ', true], ['tab', '\t', true], ['line feed', '\n', true],
  ['carriage return', '&#13;', true], ['form feed', '\f', true], ['several', '\n \t', true],
  ['nonbreaking', '&nbsp;', false], ['vertical tab', '\v', false], ['em space', '\u2003', false],
  ['ideographic', '\u3000', false], ['byte order mark', '\ufeff', false],
  ['line separator', '\u2028', false], ['narrow nonbreaking', '\u202f', false]
]) {
  const html = '<a class="skip' + separator + 'next" href="/maybe">A</a><a class="next" href="/sure">B</a>';
  test('word boundary / class / ' + label, () => {
    assert.deepEqual(titles(html, '.next'), splits ? ['A', 'B'] : ['B']);
    assert.deepEqual(titles(html, 'a:not([class~="next"])'), splits ? [] : ['A']);
  });
  test('word boundary / pagination / ' + label, () => {
    const source = validateConfig(discoverySource({ discovery: { next_selector: '.next' } }));
    const run = () => discover(page(html), source);
    if (splits) assert.throws(run, { code: 'CONTENT_INVALID', stage: 'discovery' });
    else assert.deepEqual(run().urls, [{ kind: 'next', url: origin + '/sure' }]);
  });
}

for (const [label, selector, expected] of [
  ['literal nonbreaking', '.skip\u00a0next', ['A']], ['escaped nonbreaking', '.skip\\a0 next', ['A']],
  ['escaped literal', '.skip\\\u00a0next', ['A']], ['word with nonbreaking', '[class~="skip\u00a0next"]', ['A']],
  ['word with space', '[class~="skip next"]', []], ['empty word', '[class~=""]', []],
  ['empty value', '[class=""]', ['C']], ['absent', ':not([class])', ['D']],
  ['blank value is present', '[class]', ['A', 'B', 'C', 'E', 'F']],
  ['overlapping prefixes', '.next', ['B', 'E']], ['copyright literal', '.x©', ['F']],
  ['copyright escaped', '.x\\a9 ', ['F']], ['quoted text', ':contains("A")', ['A']]
]) test('class literal / ' + label, () => {
  const html = ['skip&nbsp;next', 'skip next', '', null, 'nextish unnext next next', 'x©'].map((value, i) =>
    '<span' + (value === null ? '' : ' class="' + value + '"') + '>' + 'ABCDEF'[i] + '</span>').join('');
  assert.deepEqual(titles(html, 'span' + selector), expected);
});

for (const cp of [0x2028, 0x2029]) for (const suffix of ['', 'y']) {
  const value = String.fromCharCode(cp);
  test('class literal / escaped U+' + cp.toString(16) + (suffix ? ' inside' : ' at end'), () => {
    const html = '<a class="x' + value + suffix + '">A</a><a class="x y">B</a>';
    for (const spelling of [value, '\\' + value, '\\' + cp.toString(16) + ' '])
      assert.deepEqual(titles(html, '.x' + spelling + suffix), ['A']);
  });
}

for (const cp of [0xa0, 0x1680, 0x2003, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]) {
  test('class literal / space after hex escape U+' + cp.toString(16), () => {
    const space = String.fromCharCode(cp);
    const html = '<a class="x' + space + 'a">A</a><a class="xa">B</a>';
    for (const spelling of [space, '\\' + space, '\\' + cp.toString(16) + ' ']) {
      const value = '\\78' + spelling + 'a';
      for (const selector of ['.' + value, '[class=' + value + ']', '[class="' + value + '"]'])
        assert.deepEqual(titles(html, selector), ['A']);
    }
  });
}

test('class literal / hex terminator followed by descendant whitespace', () => {
  const html = '<div class="J"><b>A</b></div><b class="Jb">B</b>';
  for (const sep of [' ', '\r\n', '\t', '\f']) {
    assert.deepEqual(titles(html, '.\\4A' + sep + 'b'), ['B']);
    assert.deepEqual(titles(html, '.\\4A' + sep + ' b'), ['A']);
  }
});

for (const [op, value] of [['=', 'AÄ'], ['^=', 'AÄbc'], ['$=', 'bcAÄ'], ['*=', 'bcAÄde'], ['~=', 'bc AÄ de'], ['|=', 'AÄ-de']]) {
  for (const [flag, expected] of [[' i', ['A', 'B']], [' s', ['A']], ['', ['A']]]) {
    test('case flag / ' + op + (flag || ' default'), () => {
      const html = [value, value.replace('A', 'a'), value.toLowerCase()].map((v, i) =>
        '<a data-key="' + v + '">' + 'ABC'[i] + '</a>').join('');
      assert.deepEqual(titles(html, 'a[data-key' + op + '"AÄ"' + flag + ']'), expected);
    });
  }
}
for (const [selector, expected] of [
  ['[rel="aÄ"]', 'ABE'], ['[REL="aÄ"]', 'AB'], ['[rel="aÄ" s]', 'BE'],
  ['[rel="aÄ" i]', 'ABDE'], ['[rel="aä" i]', 'CF'], ['[rel="aä"]', 'CF'],
  ['[rel~="aÄ" i]', 'ABDE'], ['[rel~="aÄ"]', 'ABE'], ['[rel!="aÄ"]', 'CDF']
]) test('namespace value / ' + selector, () => {
  const group = offset => ['AÄ', 'aÄ', 'aä'].map((v, i) => '<a rel="' + v + '">' + 'ABCDEF'[i + offset] + '</a>').join('');
  const html = group(0) + '<svg>' + group(3) + '</svg>';
  assert.deepEqual(titles(html, 'a' + selector), [...expected]);
});

for (const [selector, expected] of [
  ['[data-x^=""]', []], ['[data-x$=""]', []], ['[data-x*=""]', []], ['[data-x|=""]', ['A', 'B']],
  ['[data-x!=""]', ['B', 'C']], ['[data-x!="x"]', ['A', 'B', 'D']], ['[data-x~=""]', []]
]) test('empty operands / ' + selector, () => {
  const html = '<b data-x="">A</b><b data-x="-a">B</b><b data-x="x">C</b><b>D</b>';
  assert.deepEqual(titles(html, 'b' + selector), expected);
});

test('empty marker cannot match part of a class containing a nonbreaking space', () => {
  const source = validateConfig(discoverySource({ extraction: { ...rule, item_selector: 'article', empty_selector: '.empty' } }));
  assert.throws(() => extract(page('<p class="not&nbsp;empty"></p>'), source, id), { code: 'CONTENT_INVALID', stage: 'validation' });
});

const books = { ...rule, item_selector: '.book', fields: { title: { selector: 'span[data-label="AÄ" i]' },
  code: { selector: ':scope', attribute: 'data-id' } }, id_field: 'code' };
for (const adapter of ['html', 'plugin']) test(adapter + ' value matching survives pause, resume and export', async t => {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-words-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const links = '<a class="skip&nbsp;next" href="/wrong"></a><a class="next" href="/second"></a>';
    const article = '<article class="skip&nbsp;book">Draft</article><article class="book" data-id="' + req.url +
      '"><span data-label="aä">Wrong</span><span data-label="aÄ">Book ' + req.url + '</span></article>';
    res.writeHead(200, { 'content-type': 'text/html' }).end(article + (req.url === '/start' ? links : ''));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: [origin + ':' + server.address().port + '/start'] };
  const options = { data_dir, source: discoverySource({ respect_robots_txt: false, extraction: books,
    discovery: { next_selector: '.next' } }) };
  if (adapter === 'plugin') {
    const code = moduleCode('return {api_version:"1",validation:"valid",records:context.extract(' +
      JSON.stringify(books) + '),links:context.page.url.endsWith("/start")?[{kind:"next",url:"/second"}]:[]};');
    options.source = pluginSource({ respect_robots_txt: false, discovery: {} });
    options.adapter_registry = await loadAdapterRegistry(await adapterManifest(join(data_dir, 'plugin'), { code }));
  }
  const pause = new AbortController(), events = [];
  for await (const event of collect(request, { ...options, pause_signal: pause.signal })) {
    events.push(event);
    if (event.type === 'page_result') pause.abort();
  }
  const paused = events.at(-1).data;
  assert.equal(paused.lifecycle_state, 'paused');
  assert.equal(paused.counts.pending_pages, 1);
  events.push(...await Array.fromAsync(resume(paused.run_id, options)));
  const end = events.at(-1).data;
  assert.equal(end.status, 'success');
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
  assert.deepEqual(hits, ['/start', '/second']);
  const file = await exportRun(end.run_id, { data_dir, format: 'json' });
  const rows = JSON.parse(await readFile(join(data_dir, file.path), 'utf8'));
  assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
  assert.deepEqual(rows.map(r => [r.source_record_id, r.payload.title]), hits.map(url => [url, 'Book ' + url]));
});
