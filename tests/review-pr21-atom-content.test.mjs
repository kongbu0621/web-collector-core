import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, hash, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { atom, feedSource } from './feed-fixture.mjs';

const source = feedSource({ respect_robots_txt: false });
const config = validateConfig(source);
const records = (text, cfg = config) => extract({ text, url: 'http://127.0.0.1/list', media_type: 'application/atom+xml' }, cfg, 'feed');
const entry = (body, id = 'urn:x') => '<a:entry xmlns:s="urn:svg" xmlns:t="urn:tags"><a:id>' + id + '</a:id>' +
  '<a:title>Story</a:title><a:updated>2026-12-11T00:00:00Z</a:updated>' + body + '</a:entry>';
const inline = (type, body) => '<a:content type="' + type + '">' + body + '</a:content>';
const row = (body, cfg) => records(atom(entry(body)), cfg)[0];
const circle = r => inline('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><circle r="' + r + '"/></svg>');
const external = '<a:content xml:base="../assets/" src="data"/>';

for (const type of ['application/xml', 'text/xml', 'IMAGE/SVG+XML', 'application/xhtml+xml',
  'application/mathml+xml', 'application/vnd.example.widget+xml', 'custom/xml',
  'text/xml-external-parsed-entity', 'Application/XML-External-Parsed-Entity; charset=utf-8',
  ' Text/XML ', 'image/svg+XML ; charset=UTF-8', 'application/xml; profile=&quot;v;1&quot;']) {
  test('Atom keeps inline XML structure and declared media type / ' + type, () => {
    const r = row(inline(type, '<s:shape t:x="A &amp; B"><s:point/>中文&#13;🙂</s:shape>'));
    assert.equal(r.payload.content, '<s:shape t:x="A &amp; B" xmlns:s="urn:svg" xmlns:t="urn:tags">' +
      '<s:point xmlns:s="urn:svg"></s:point>中文&#13;🙂</s:shape>');
    assert.equal(r.payload.content_type, type.replaceAll('&quot;', '"'));
    assert.equal(r.payload.content_url, null);
    assert.equal(r.content_hash, hash(r.payload));
    assert.equal(row(inline(type, r.payload.content)).content_hash, r.content_hash);
  });
}

for (const type of ['text', 'html', 'text/html', 'text/plain', 'application/json', 'application/xmlx',
  'application/xml+json', 'image/svg+xml.extra', 'image/xmLish', 'application/x-xml', 'notxml',
  'text/plain; format=image/svg+xml', 'application/ xml', 'a/b/xml', 'application/xml&#160;', 'XHTML']) {
  test('plain or non-XML content stays decoded / ' + type, () => {
    const r = row(inline(type, '  A &amp; B &lt;tag&gt;  '));
    assert.equal(r.payload.content, 'A & B <tag>');
  });
}

for (const [escaped, expected] of [
  ['&lt;x/&gt;', '&lt;x/&gt;'], ['<![CDATA[<x/>]]>', '&lt;x/&gt;'], ['A &amp; B', 'A &amp; B'],
  ['<p a="x&#13;y"/>', '<p a="x&#13;y"></p>'], ['<p a="x&#10;y"/>', '<p a="x&#10;y"></p>'],
  ['<p a="x&#9;y"/>', '<p a="x&#9;y"></p>'], ['<p>x\r\ny</p>', '<p>x\ny</p>'],
  ['<p>&#13;&#10;</p>', '<p>&#13;\n</p>'], ['<p/><p/>', '<p></p><p></p>'],
  ['a<b/>c', 'a<b></b>c'], ['<p xmlns=""><i/></p>', '<p xmlns=""><i></i></p>'],
]) test('Atom XML fragments retain text and markup boundaries / ' + JSON.stringify(escaped), () => {
  const r = row(inline('application/xml-external-parsed-entity', escaped));
  assert.equal(r.payload.content, expected);
  assert.equal(row(inline('application/xml-external-parsed-entity', expected)).content_hash, r.content_hash);
});

test('only Atom content takes XML media types, XHTML text constructs still preserve markup', () => {
  const xml = atom(entry('<a:summary type="application/xml">A &amp; B</a:summary>' +
    '<a:content t:type="application/xml">A &amp; B</a:content>')).replace('>Story</a:title>', ' type="xhtml"><b>Title</b></a:title>');
  const [r] = records(xml);
  assert.equal(r.payload.title, '<b>Title</b>');
  assert.equal(r.payload.summary, 'A & B');
  assert.equal(r.payload.content, 'A & B');
  assert.equal(r.payload.content_type, 'text');
});

for (const [body, type, url] of [
  ['', null, null], ['<a:content/>', 'text', null], ['<a:content src=""/>', null, null],
  [external, null, 'http://127.0.0.1/assets/data'],
  ['<a:content src="doc" type="application/xml"/>', 'application/xml', 'http://127.0.0.1/articles/doc'],
]) test('Atom external content never assumes an inline type / ' + body, () => {
  const { payload } = row(body);
  assert.equal(payload.content, null);
  assert.equal(payload.content_type, type);
  assert.equal(payload.content_url, url);
});

test('external content cannot carry inline XML or satisfy a required undeclared media type', () => {
  const cfg = validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { mime: 'content_type' }, required_fields: ['mime'] } }));
  assert.throws(() => row(external, cfg), { code: 'CONTENT_INVALID', stage: 'validation' });
  assert.throws(() => row('<a:content src="doc" type="text/xml"><s:shape/></a:content>'),
    { code: 'CONTENT_INVALID', stage: 'feed' });
});

test('XML attributes change projected content, keep Atom ID and can supply mapped IDs', () => {
  const a = row(circle(1)), b = row(circle(2));
  assert.match(a.payload.content, /<circle r="1"/);
  assert.match(b.payload.content, /<circle r="2"/);
  assert.equal(a.record_key, b.record_key);
  assert.notEqual(a.content_hash, b.content_hash);
  const cfg = validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { doc: 'content' }, id_field: 'doc' } }));
  const rows = records(atom(entry(circle(1)) + entry(circle(2), 'y')), cfg);
  assert.deepEqual(rows.map(r => r.source_record_id), [a.payload.content, b.payload.content]);
  assert.notEqual(rows[0].record_key, rows[1].record_key);
  assert.throws(() => records(atom(entry(circle(1)) + entry(circle(1), 'y')), cfg),
    { code: 'CONTENT_INVALID', stage: 'validation' });
});

test('XML and XHTML share the serialized byte limit across fields and entries', () => {
  const first = '<a:summary type="xhtml"><b>🙂</b></a:summary>' + inline('text/xml', '<s:p>汉字</s:p>');
  const xml = atom(entry(first) + entry(circle(2), 'y'));
  const size = Buffer.byteLength('<b>🙂</b><s:p xmlns:s="urn:svg">汉字</s:p>' + row(circle(2)).payload.content);
  const read = max_response_bytes => records(xml, validateConfig(feedSource({ limits: { max_response_bytes } })));
  assert.equal(read(size).length, 2);
  assert.equal(read(size + 1).length, 2);
  assert.throws(() => read(size - 1), { code: 'BUDGET_EXCEEDED', stage: 'feed' });
});

test('resume and export keep XML attribute revisions and reject a page over the markup budget', async () => {
  const oversized = atom(entry('') + entry(inline('application/xml', '<s:g/>'.repeat(60)), 'urn:y'));
  const max_response_bytes = Buffer.byteLength(oversized) + 1;
  assert.ok(Buffer.byteLength('<s:g xmlns:s="urn:svg"></s:g>'.repeat(60)) > max_response_bytes);
  const data_dir = await mkdtemp(join(tmpdir(), 'atom-content-'));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('Content-Type', 'application/atom+xml');
    res.end(req.url === '/bad' ? oversized :
      atom(entry(circle(req.url === '/first' ? 1 : 2)) + entry(external, 'urn:remote')));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = paths => ({ schema_version: '4', source_id: source.source_id, seed_urls: paths.map(p => base + p) });
    const pause = new AbortController(), events = [];
    for await (const e of collect(request(['/first', '/second', '/repeat']), { data_dir, source, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    const done = (await Array.fromAsync(resume(paused.run_id, { data_dir }))).at(-1).data;
    assert.equal(done.status, 'success');
    assert.equal(done.counts.records, 3);
    const read = async id => JSON.parse(await readFile(join(data_dir, (await exportRun(id, { data_dir, format: 'json' })).path), 'utf8'));
    const rows = await read(done.run_id);
    assert.deepEqual(rows.map(r => r.payload.content), [row(circle(1)).payload.content, null, row(circle(2)).payload.content]);
    assert.equal(rows[0].record_key, rows[2].record_key);
    assert.equal(rows[1].payload.content_url, base + '/assets/data');
    assert.equal(rows[1].payload.content_type, null);
    for (const r of rows) assert.equal(r.content_hash, hash(r.payload));
    const limited = feedSource({ respect_robots_txt: false, limits: { max_response_bytes } });
    const failed = await Array.fromAsync(collect(request(['/bad']), { data_dir, source: limited }));
    assert.equal(failed.at(-1).data.errors.BUDGET_EXCEEDED, 1);
    assert.equal(failed.some(e => e.type === 'record_committed'), false);
    assert.deepEqual(await read(failed.at(-1).data.run_id), []);
    assert.deepEqual(hits, ['/first', '/second', '/repeat', '/bad']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  }
});
