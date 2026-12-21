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
const records = (text, cfg = config) => extract({ text, url: 'http://127.0.0.1/list', media_type: 'application/xml' }, cfg, 'feed');
const xml = 'http://www.w3.org/XML/1998/namespace';
const xmlns = 'http://www.w3.org/2000/xmlns/';
const atomNS = 'http://www.w3.org/2005/Atom';
const entry = (body, id = 'urn:x') => '<a:entry><a:id>' + id + '</a:id><a:title>Story</a:title>' +
  '<a:updated>2026-12-11T00:00:00Z</a:updated>' + body + '</a:entry>';
const content = body => '<a:content type="application/xml">' + body + '</a:content>';
const item = body => '<item><title>Story</title>' + body + '</item>';
const malformed = { code: 'PARSE_ERROR', stage: 'feed' };
const mapped = validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { key: 'link' }, id_field: 'key' } }));

for (const [label, markup] of Object.entries({
  'default XML namespace': '<x xmlns="' + xml + '"/>',
  'default XMLNS namespace': '<x xmlns="' + xmlns + '"/>',
  'other prefix for XML': '<x xmlns:p="' + xml + '"/>',
  'other prefix for XMLNS': '<x xmlns:p="' + xmlns + '"/>',
  'explicit xmlns declaration': '<x xmlns:xmlns="' + xmlns + '"/>',
  'rebound xmlns': '<x xmlns:xmlns="urn:bad"/>',
  'rebound xml': '<x xmlns:xml="urn:bad"/>',
  'empty xml': '<x xmlns:xml=""/>',
  'empty unused prefix': '<x xmlns:p=""/>',
  'cleared inherited prefix': '<x xmlns:p="urn:old"><y xmlns:p=""/></x>',
  'xmlns element prefix': '<xmlns:article/>',
  'encoded reserved URI': '<x xmlns:p="' + xml.replace('XML', '&#88;ML') + '"/>',
  'alias declared after use': '<x p:lang="zh" xmlns:p="' + xml + '"/>',
  'undeclared name': '<missing:article/>',
  'unbound after sibling': '<x><u xmlns:p="urn:y"/><p:e/></x>'
})) {
  test('Atom rejects malformed XML namespace in inline content / ' + label, () => {
    assert.throws(() => records(atom(entry(content(markup)))), malformed);
  });
  test('RSS rejects malformed XML namespace in ignored extension / ' + label, () => {
    assert.throws(() => records(rss(item(markup))), malformed);
  });
}

for (const prefix of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'story']) {
  test('an undeclared prefix cannot supply a tag or attribute / ' + prefix, () => {
    assert.throws(() => records(rss(item('<' + prefix + ':extra/>'))), malformed);
    assert.throws(() => records(atom(entry('<a:link href="story" ' + prefix + ':attr="x"/>'))), malformed);
  });
  test('declared prefixes resolve through root, shadowing and sibling restoration / ' + prefix, () => {
    const name = prefix + ':doc', decl = 'xmlns:' + prefix;
    const tag = '<' + name + ' ' + prefix + ':v="1"/>';
    const doc = atom(entry(content('<wrap>' + tag + '<inner ' + decl + '="urn:inner">' + tag + '</inner>' + tag + '</wrap>')))
      .replace('<a:feed ', '<a:feed ' + decl + '="urn:root" ');
    const outer = '<' + name + ' ' + prefix + ':v="1" ' + decl + '="urn:root"></' + name + '>';
    const inner = outer.replace('urn:root', 'urn:inner');
    const [r] = records(doc);
    assert.equal(r.payload.content, '<wrap>' + outer + '<inner ' + decl + '="urn:inner">' + inner + '</inner>' + outer + '</wrap>');
    assert.equal(records(atom(entry(content(r.payload.content))))[0].content_hash, r.content_hash);
    const aliased = atom(entry('')).replaceAll('a:', prefix + ':').replace('xmlns:a=', decl + '=');
    assert.equal(records(aliased)[0].source_record_id, 'urn:x');
  });
}

test('reserved bindings are checked before resolving any link or projecting an ID', () => {
  const link = attrs => atom(entry('<a:link ' + attrs + ' href="story"/>'));
  for (const attrs of ['p:base="../other/" xmlns:p="' + xml + '"', 'xmlns:p="' + xml + '" p:base="../other/"'])
    assert.throws(() => records(link(attrs), mapped), malformed);
  const base = 'xml:base="../other/"';
  for (const attrs of [base, base + ' xmlns:xml="' + xml + '"']) {
    assert.equal(records(link(attrs), mapped)[0].source_record_id, 'http://127.0.0.1/other/story');
  }
  assert.equal(records(link('p:base="../other/" xmlns:p="urn:extension"'), mapped)[0].source_record_id,
    'http://127.0.0.1/articles/story');
});

test('default namespace can be cleared without changing siblings or unprefixed attributes', () => {
  const doc = atom(entry(content('<r xmlns="urn:first" v="1" xmlns:p="urn:first" p:v="2">' +
    '<x xmlns=""><y/></x><z/></r>')));
  const [r] = records(doc);
  assert.equal(r.payload.content, '<r xmlns="urn:first" v="1" xmlns:p="urn:first" p:v="2">' +
    '<x xmlns=""><y></y></x><z xmlns="urn:first"></z></r>');
  assert.equal(records(atom(entry(content(r.payload.content))))[0].content_hash, r.content_hash);
});

test('namespace declarations on empty feeds are checked even without entries', () => {
  assert.throws(() => records(atom('').replace('<a:feed ', '<a:feed xmlns:p="" ')), malformed);
  assert.throws(() => records(rss('').replace('<rss ', '<rss xmlns:p="' + xml + '" ')), malformed);
  assert.deepEqual(records(atom('').replace('<a:feed ', '<a:feed xmlns:xml="' + xml + '" ')), []);
  assert.deepEqual(records(rss('').replace('<rss ', '<rss xmlns="" ')), []);
});

test('ordinary element names and literal markup are not namespace declarations', () => {
  const literal = '<xmlns:x xmlns:q=""/>';
  const [r] = records(atom(entry('<a:summary><![CDATA[' + literal + ']]></a:summary>' +
    '<!--' + literal + '-->' + content('<xmlns xml:lang="zh"><x xmlns:p="' + atomNS + '"/></xmlns>'))));
  assert.equal(r.payload.summary, literal);
  assert.equal(r.payload.content, '<xmlns xml:lang="zh"><x xmlns:p="' + atomNS + '"></x></xmlns>');
});

test('resume preserves scoped XML and malformed bindings commit no prefix or follow-up links', async () => {
  const data_dir = await mkdtemp(join(tmpdir(), 'feed-ns-'));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('Content-Type', 'application/xml');
    const binding = req.url === '/bad' ? xml : 'urn:' + req.url.slice(1);
    const body = '<a:link xmlns:p="' + binding + '" p:base="/wrong/" href="story"/>' +
      content('<p:x xmlns:p="' + binding + '"/>');
    res.end(atom((req.url === '/bad' ? entry('', 'prefix') : '') + entry(body)));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = paths => ({ schema_version: '4', source_id: source.source_id, seed_urls: paths.map(p => base + p) });
    const pause = new AbortController(), events = [];
    for await (const e of collect(request(['/first', '/next']), { data_dir, source, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    const done = (await Array.fromAsync(resume(paused.run_id, { data_dir }))).at(-1).data;
    assert.equal(done.status, 'success');
    const read = async id => JSON.parse(await readFile(join(data_dir, (await exportRun(id, { data_dir, format: 'json' })).path), 'utf8'));
    const rows = await read(done.run_id);
    assert.deepEqual(rows.map(r => r.payload.content), ['<p:x xmlns:p="urn:first"></p:x>', '<p:x xmlns:p="urn:next"></p:x>']);
    assert.equal(rows[0].record_key, rows[1].record_key);
    for (const r of rows) {
      assert.equal(r.payload.link, base + '/articles/story');
      assert.equal(r.content_hash, hash(r.payload));
    }
    const failed = await Array.fromAsync(collect(request(['/bad']), { data_dir, source }));
    assert.equal(failed.at(-1).data.errors.PARSE_ERROR, 1);
    assert.equal(failed.some(e => e.type === 'record_committed'), false);
    assert.deepEqual(await read(failed.at(-1).data.run_id), []);
    assert.deepEqual(hits, ['/first', '/next', '/bad']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  }
});
