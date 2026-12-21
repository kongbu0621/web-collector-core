import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, hash, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { atom, feedSource, rss } from './feed-fixture.mjs';

const source = feedSource({ respect_robots_txt: false });
const config = validateConfig(source);
const page = text => ({ text, url: 'http://127.0.0.1/list', media_type: 'application/xml' });
const records = (text, cfg = config) => extract(page(text), cfg, 'feed');
const row = (text, cfg) => records(text, cfg)[0];
const item = (value, extra = '') => '<item><title>' + value + '</title>' + extra + '</item>';
const entry = body => atom('<a:entry><a:id>urn:x</a:id><a:title>A</a:title><a:updated>now</a:updated>' + body + '</a:entry>');
const xhtml = body => entry('<a:content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">' +
  body + '</div></a:content>');
const parseError = { code: 'PARSE_ERROR', stage: 'feed' };

for (const [label, raw, normal, attribute] of [
  ['CRLF', '\r\n', '\n', ' '], ['CR', '\r', '\n', ' '], ['LF', '\n', '\n', ' '], ['tab', '\t', '\t', ' '],
  ['two breaks', '\r\r\n', '\n\n', '  '], ['reverse pair', '\n\r', '\n\n', '  '],
  ['mixed', ' \t\r\n\r\t ', ' \t\n\n\t ', '      '], ['non-XML spaces', '\u00a0\u2028', '\u00a0\u2028', '\u00a0\u2028'],
]) {
  test('RSS text, CDATA and nested fields / ' + label, () => {
    const value = 'left' + raw + 'right', expected = 'left' + normal + 'right';
    const r = row(rss(item(value, '<description><![CDATA[' + value + ']]></description>' +
      '<category>left<b>' + raw + '</b>right</category><author>' + value + '</author>')));
    for (const key of ['title', 'summary', 'content']) assert.equal(r.payload[key], expected);
    assert.deepEqual(r.payload.categories, [expected]);
    assert.deepEqual(r.payload.authors, [expected]);
    assert.equal(r.content_hash, hash(r.payload));
  });

  for (const quote of ['"', "'"]) test('Atom attributes / ' + label + ' / ' + quote, () => {
    const value = 'left' + raw + 'right', expected = 'left' + attribute + 'right';
    const attr = quote + value + quote;
    const r = row(entry('<a:category term=' + attr + '/><a:category term=' + attr + '/>' +
      '<a:link xml:base=' + quote + value + '/' + quote + ' href=' + attr + '/><a:content src=' + attr + '/>'));
    assert.deepEqual(r.payload.categories, [expected, expected]);
    const path = encodeURIComponent(expected);
    assert.equal(r.payload.link, 'http://127.0.0.1/articles/' + path + '/' + path);
    assert.equal(r.payload.content_url, 'http://127.0.0.1/articles/' + path);
  });

  test('XHTML literal attributes and text / ' + label, () => {
    const content = row(xhtml('<b data-v="x' + raw + 'y">x' + raw + 'y</b>')).payload.content;
    assert.equal(content, '<div xmlns="http://www.w3.org/1999/xhtml"><b data-v="x' + attribute +
      'y" xmlns="http://www.w3.org/1999/xhtml">x' + normal + 'y</b></div>');
  });
}

for (const [ref, decoded, encoded] of [
  ['&#9;', '\t', '&#9;'], ['&#10;', '\n', '&#10;'], ['&#13;', '\r', '&#13;'],
  ['&#x9;', '\t', '&#9;'], ['&#xA;', '\n', '&#10;'], ['&#xD;', '\r', '&#13;'],
  ['&#13;&#10;', '\r\n', '&#13;&#10;'], ['&#x0d;&#x000a;', '\r\n', '&#13;&#10;'],
]) {
  test('character references preserve their value / ' + ref, () => {
    const r = row(entry('<a:category term="x\t' + ref + '\r\ny"/><a:summary>x' + ref + 'y</a:summary>'));
    assert.deepEqual(r.payload.categories, ['x ' + decoded + ' y']);
    assert.equal(r.payload.summary, 'x' + decoded + 'y');
    assert.equal(row(rss(item('x<![CDATA[' + ref + ']]>y'))).payload.title, 'x' + ref + 'y');
  });

  test('XHTML round trip / ' + ref, () => {
    const r = row(xhtml('<i title="x' + ref + 'y">x' + ref + 'y</i>'));
    const content = r.payload.content;
    assert.ok(content.includes('title="x' + encoded + 'y"'));
    assert.ok(content.includes('>x' + decoded.replaceAll('\r', '&#13;') + 'y</i>'));
    const replay = row(entry('<a:content type="xhtml">' + content + '</a:content>'));
    assert.equal(replay.payload.content, content);
    assert.equal(replay.content_hash, r.content_hash);
  });
}

for (const [label, xml] of Object.entries({
  'unescaped attribute delimiter': entry('<a:category term="a<b"/>'),
  'single quoted attribute': entry("<a:link href='x<y'/>"),
  'raw delimiter after tab': entry('<a:link data-x="a\tb" href="x\n<y"/>'),
  'RSS extension attribute': rss(item('ok', '<x foo="a<b"/>')),
  'CDATA close in text': rss(item('a]]>b')), 'CDATA close after markup': rss(item('a<b/>]]>b')),
  'extra close': rss(item('<![CDATA[a]]>]]>')),
  'lowercase CDATA': rss(item('<![cdata[abc]]>')), 'mixed CDATA': entry('<a:summary><![CData[x]]></a:summary>'),
  'unfinished comment': rss(item('a<!--<x>')), 'unfinished CDATA': rss(item('<![CDATA[a')),
  'unfinished instruction': rss(item('a<?test data')), 'unfinished attribute': rss(item('<x data-x="bad/>')),
  'overlapping comment delimiters': rss(item('a<!-->b')), 'tag inside tag': rss(item('a<b<c/>')),
})) test('ill-formed XML / ' + label, () => assert.throws(() => records(xml), parseError));

for (const [label, xml, expected] of [
  ['comment', 'a<!-- x="a<b" ]]> \t -->b', 'ab'],
  ['instruction', 'a<?sample x="a<b" ]]> \t ?>b', 'ab'],
  ['CDATA', '<![CDATA[<tag v="a\tb">z\r\nx</tag>]]>', '<tag v="a\tb">z\nx</tag>'],
  ['CDATA ending in brackets', '<![CDATA[a]]]]><![CDATA[>b]]>', 'a]]>b'],
  ['escaped close', 'a]]&gt;b', 'a]]>b'], ['encoded bracket', 'a]&#93;>b', 'a]]>b'],
  ['separate text nodes', 'a]]<!--x-->>b', 'a]]>b'],
  ['quote in text', 'a"b\'c\r\n<b>d</b>', 'a"b\'c\nd'],
]) test('protected XML boundaries / ' + label, () => assert.equal(row(rss(item(xml))).payload.title, expected));

test('markup in attribute values stays data after decoding', () => {
  const r = row(entry('<a:category term="a]]>b"/><a:category term="a&lt;b&#60;c&quot;\td"/>' +
    '<a:category term=\'a&gt;b&#39;\tc\'/>'));
  assert.deepEqual(r.payload.categories, ['a]]>b', 'a<b<c" d', "a>b' c"]);
});

test('XML normalization precedes classification, identity and duplicate checks', () => {
  const make = s => item('a' + s + 'b', '<guid isPermaLink="false">key' + s + '1</guid>');
  const a = row(rss(make('\n'))), b = row(rss(make('\r\n'))), c = row(rss(make('&#13;')));
  assert.equal(a.source_record_id, b.source_record_id);
  assert.equal(a.record_key, b.record_key);
  assert.equal(a.content_hash, b.content_hash);
  assert.notEqual(a.record_key, c.record_key);
  assert.throws(() => records(rss(make('\r') + make('\n'))), { code: 'CONTENT_INVALID', stage: 'validation' });
  const named = validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { key: 'title' }, id_field: 'key' } }));
  assert.equal(row(rss(make('\r')), named).source_record_id, 'a\nb');
});

test('XHTML byte budget applies to escaped whitespace across entries', () => {
  const body = '<b data-t="a&#9;b&#10;c&#13;d">中文&#13;🙂</b>';
  const one = row(xhtml(body)).payload.content;
  const xml = xhtml(body).replace('</a:entry>', '</a:entry><a:entry><a:id>y</a:id><a:title>B</a:title>' +
    '<a:updated>now</a:updated><a:content type="xhtml">' + one + '</a:content></a:entry>');
  const size = 2 * Buffer.byteLength(one);
  const read = max_response_bytes => records(xml, validateConfig(feedSource({ limits: { max_response_bytes } })));
  assert.equal(read(size).length, 2);
  assert.throws(() => read(size - 1), { code: 'BUDGET_EXCEEDED', stage: 'feed' });
});

test('collector keeps normalized records through pause, resume and export, rejecting a malformed page atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feed-xml-'));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('Content-Type', 'application/xml');
    res.end(req.url === '/bad' ? rss(item('prefix') + item('a]]>b')) :
      rss(item('one' + (req.url === '/first' ? '\r\n' : '\n') + 'two', '<guid isPermaLink="false">x</guid>')));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const request = paths => ({ schema_version: '4', source_id: source.source_id,
      seed_urls: paths.map(path => 'http://127.0.0.1:' + server.address().port + path) });
    const data_dir = root, pause = new AbortController(), events = [];
    for await (const e of collect(request(['/first', '/second']), { data_dir, source, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    const done = (await Array.fromAsync(resume(paused.run_id, { data_dir }))).at(-1).data;
    assert.equal(done.status, 'success');
    assert.equal(done.counts.records, 1);
    const read = async id => JSON.parse(await readFile(join(root, (await exportRun(id, { data_dir, format: 'json' })).path), 'utf8'));
    const rows = await read(done.run_id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.title, 'one\ntwo');
    const failed = await Array.fromAsync(collect(request(['/bad']), { data_dir, source }));
    assert.equal(failed.at(-1).data.errors.PARSE_ERROR, 1);
    assert.equal(failed.some(e => e.type === 'record_committed'), false);
    assert.deepEqual(await read(failed.at(-1).data.run_id), []);
    assert.deepEqual(hits, ['/first', '/second', '/bad']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
