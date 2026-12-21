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
const entry = (body, id = 'urn:x') => '<a:entry><a:id>' + id + '</a:id><a:title>Story</a:title>' +
  '<a:updated>2026-12-11T00:00:00Z</a:updated>' + body + '</a:entry>';
const row = (body, cfg) => records(atom(entry(body)), cfg)[0];
const author = value => '<a:author><a:name>' + value + '</a:name></a:author>';
const origin = body => '<a:source>' + body + '</a:source>';
const pdf = '<a:link href="paper.pdf" type="application/pdf"/>';
const story = '<a:link xml:base="html/" href="story" type="TEXT/HTML; charset=utf-8"/>';
const alternate = 'http://www.iana.org/assignments/relation/alternate';
const url = 'http://127.0.0.1/articles/';

for (const ns of ['prefixed', 'default']) {
  for (let mask = 0; mask < 8; mask++) {
    test('Atom author precedence ' + ns + ' feed/source/entry ' + mask.toString(2).padStart(3, '0'), () => {
      let xml = atom(entry(origin((mask & 2 ? author('X') + author('Y') : '') +
        '<a:id>urn:source</a:id><a:link href="/source"/>') + (mask & 1 ? author('A') + author('B') : '')));
      if (!(mask & 4)) xml = xml.replace(author('Feed Author'), '');
      if (ns === 'default') xml = xml.replace('xmlns:a=', 'xmlns=').replaceAll('a:', '');
      const [r] = records(xml);
      assert.deepEqual(r.payload.authors, mask & 1 ? ['A', 'B'] : mask & 2 ? ['X', 'Y'] : mask & 4 ? ['Feed Author'] : []);
      assert.equal(r.source_record_id, 'urn:x');
      assert.equal(r.payload.link, null);
    });
  }
}

test('only direct Atom source, author and name children participate, including prefix aliases', () => {
  const r = row('<source xmlns="urn:other">' + author('Foreign') + '</source>' +
    '<wrapper>' + origin(author('Nested')) + '</wrapper><b:source xmlns:b="http://www.w3.org/2005/Atom">' +
    '<author><a:name>Foreign</a:name></author><b:author><name>Wrong</name><a:name>A &amp; B</a:name></b:author>' +
    '<a:contributor><a:name>Contributor</a:name></a:contributor></b:source>');
  assert.deepEqual(r.payload.authors, ['A & B']);
});

for (const value of ['<a:author/>', author('  '), '<a:author><name>Foreign</name></a:author>']) {
  test('empty author blocks attribution to a different publisher ' + value, () => {
    assert.deepEqual(row(origin(value)).payload.authors, []);
    assert.deepEqual(row(value + origin(author('Source'))).payload.authors, []);
    assert.deepEqual(row(origin(value + author('Real'))).payload.authors, ['Real']);
  });
}

test('author lists stay independent across siblings and preserve repeated names', () => {
  const [a, b, c] = records(atom(entry('') + entry(origin(author('X') + author('X')), 'b') + entry(origin(''), 'c')));
  a.payload.authors.push('Extra');
  assert.deepEqual(b.payload.authors, ['X', 'X']);
  assert.deepEqual(c.payload.authors, ['Feed Author']);
});

for (const direct of ['', author('Own')]) {
  test('duplicate Atom sources are ambiguous even with direct author ' + Boolean(direct), () => {
    assert.throws(() => row(direct + origin('') + '<source xmlns="http://www.w3.org/2005/Atom"/>'),
      { code: 'CONTENT_INVALID', stage: 'feed' });
  });
}

for (const type of ['text/html', 'TEXT/HTML', 'text/html;charset=utf-8', 'TeXt/HtMl ; charset=&quot;UTF-8&quot;',
  ' text/html ', '&#9;Text/Html&#10;', 'text/html&#13;;x=y']) {
  for (const rel of ['', ' rel="alternate"', ' rel="' + alternate + '"']) {
    test('first HTML alternate wins ' + type + rel, () => {
      const link = '<a:link' + rel + ' type="' + type + '" xml:base="../news/" href="story"/>';
      assert.equal(row(pdf + link + '<a:link type="text/html" href="later"/>').payload.link, 'http://127.0.0.1/news/story');
    });
  }
}

for (const attributes of ['type="text/htmlx"', 'type="application/xhtml+xml"', 'type="text/html x"',
  'type="other;text/html"', 'type="text/html+json"', 'type="text/html&#160;"', 'type="text /html"',
  'type="text/html" rel="self"', 'type="text/html" rel="ALTERNATE"', 'type="text/html" rel=""',
  'type="text/html" rel="' + alternate + '/extra"', 'type="text/html" rel="alternate self"',
  'type="text/html" rel="https://www.iana.org/assignments/relation/alternate"', 'a:type="text/html"']) {
  test('preserve first alternate over lookalike ' + attributes, () => {
    assert.equal(row(pdf + '<a:link ' + attributes + ' href="wrong"/>').payload.link, url + 'paper.pdf');
  });
}

test('unusable or non-alternate links do not hide an available destination', () => {
  const empty = '<a:link type="text/html"/><a:link href=" " type="text/html"/><a:link rel="self" href="self"/>';
  assert.equal(row(empty).payload.link, null);
  assert.equal(row(empty + pdf).payload.link, url + 'paper.pdf');
  assert.equal(row(pdf + empty + story).payload.link, url + 'html/story');
  assert.equal(row('<a:link rel="' + alternate + '" href="first"/>' + pdf).payload.link, url + 'first');
});

test('a selected invalid link fails the page even with a valid fallback', () => {
  assert.throws(() => row(pdf + story.replace('href="story"', 'href="file:///story"')),
    { code: 'CONTENT_INVALID', stage: 'feed' });
});

test('mapped link identity follows the selected URL, author changes affect only projected payloads', () => {
  const cfg = validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { key: 'link' }, id_field: 'key' } }));
  const body = name => pdf + story + origin(author(name));
  const a = row(body('A'), cfg), b = row(body('B'), cfg);
  assert.equal(a.source_record_id, url + 'html/story');
  assert.equal(a.record_key, b.record_key);
  assert.equal(a.content_hash, b.content_hash);
  assert.throws(() => records(atom(entry(body('A')) + entry('<a:link href="html/story"/>', 'urn:y')), cfg),
    { code: 'CONTENT_INVALID', stage: 'validation' });
  assert.notEqual(row(body('A')).content_hash, row(body('B')).content_hash);
});

test('resume retains an author correction, ignores the unchanged repeat and rejects ambiguous pages atomically', async () => {
  const data_dir = await mkdtemp(join(tmpdir(), 'atom-metadata-'));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('Content-Type', 'application/atom+xml');
    res.end(atom(req.url === '/bad' ? entry('') + entry(origin('') + origin(''), 'urn:y') :
      entry(pdf + story + origin(author(req.url === '/first' ? 'Original' : 'Corrected')))));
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
    assert.equal(done.counts.records, 2);
    const read = async id => JSON.parse(await readFile(join(data_dir, (await exportRun(id, { data_dir, format: 'json' })).path), 'utf8'));
    const rows = await read(done.run_id);
    assert.deepEqual(rows.map(r => r.payload.authors), [['Original'], ['Corrected']]);
    assert.equal(rows[0].record_key, rows[1].record_key);
    for (const r of rows) {
      assert.equal(r.payload.link, base + '/articles/html/story');
      assert.equal(r.content_hash, hash(r.payload));
    }
    const failed = await Array.fromAsync(collect(request(['/bad']), { data_dir, source }));
    assert.equal(failed.at(-1).data.errors.CONTENT_INVALID, 1);
    assert.equal(failed.some(e => e.type === 'record_committed'), false);
    assert.deepEqual(await read(failed.at(-1).data.run_id), []);
    assert.deepEqual(hits, ['/first', '/second', '/repeat', '/bad']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  }
});
