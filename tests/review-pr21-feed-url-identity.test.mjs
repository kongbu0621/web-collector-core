import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, hash, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { discover } from '../dist/adapters/discover.js';
import { atom, feedSource, rss } from './feed-fixture.mjs';

const source = feedSource({ respect_robots_txt: false });
const config = validateConfig(source);
const base = 'http://127.0.0.1/';
const rows = (text, cfg = config) => extract({ text, url: base + 'list', media_type: 'application/xml' }, cfg, 'feed');
const entry = (id, body = '') => '<a:entry><a:id>' + id + '</a:id><a:title>  Story  </a:title>' +
  '<a:updated>now</a:updated>' + body + '</a:entry>';
const item = body => '<item><title>  Story  </title>' + body + '</item>';
const article = value => item('<link>' + value + '</link>');
const mapped = field => validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { key: field }, id_field: 'key' } }));
const linkId = mapped('link'), contentId = mapped('content_url');
const discovery = validateConfig(feedSource({ extraction: { adapter: 'json', fields: { k: ['id'] }, required_fields: ['k'] },
  discovery: { json_next_path: ['next'] } }));

// The non-ASCII characters removed by JavaScript trim() are data in URLs.
for (const cp of [0xa0, 0x1680, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]) {
  const ch = String.fromCodePoint(cp), escaped = encodeURIComponent(ch), ref = '&#' + cp + ';';
  const label = 'U+' + cp.toString(16).toUpperCase();
  test('RSS link fallback matches pagination and encoded URLs / ' + label, () => {
    const [plain, path, query] = rows(rss(article('/story') + article(' /story' + ref + ' ') + article('/story?q=x' + ch)));
    assert.equal(plain.source_record_id, base + 'story');
    assert.equal(path.source_record_id, base + 'story' + escaped);
    assert.equal(query.source_record_id, base + 'story?q=x' + escaped);
    assert.notEqual(path.record_key, plain.record_key);
    assert.equal(path.record_key, rows(rss(article('/story' + escaped)))[0].record_key);
    const next = discover({ url: base + 'list', text: JSON.stringify({ next: '/story' + ch }) }, discovery);
    assert.equal(path.payload.link, next.urls[0].url);
    assert.throws(() => rows(rss(article('/story' + ch) + article('/story' + escaped))),
      { code: 'CONTENT_INVALID', stage: 'validation' });
  });

  test('Atom preserves Unicode in selected link and external body / ' + label, () => {
    const doc = atom(entry('id', '<a:link href="file.pdf"/><a:link type="text/html" href="' + ref + '"/>' +
      '<a:content xml:base="../files/" src="' + ch + 'photo' + ref + '"/>'));
    const [row] = rows(doc);
    assert.equal(row.payload.link, base + 'articles/' + escaped);
    assert.equal(row.payload.content_url, base + 'files/' + escaped + 'photo' + escaped);
    assert.equal(rows(doc, linkId)[0].source_record_id, row.payload.link);
    assert.equal(rows(doc, contentId)[0].source_record_id, row.payload.content_url);
    assert.equal(row.source_record_id, 'id');
  });

  test('opaque IDs preserve distinct characters without URL conversion / ' + label, () => {
    const name = ' \t' + ref + 'story' + ch + '&#13; ';
    const [permalink, opaque] = rows(rss(item('<guid> /story' + ch + ' </guid>') +
      item('<guid isPermaLink="false">' + name + '</guid>')));
    assert.equal(permalink.payload.link, base + 'story' + escaped);
    assert.equal(permalink.source_record_id, '/story' + ch);
    assert.equal(opaque.payload.link, null);
    assert.equal(opaque.source_record_id, ch + 'story' + ch);
    const [a, b, c] = rows(atom(entry('urn:x') + entry(' urn:x' + ref + '\n') + entry('urn:x' + escaped)));
    assert.deepEqual([a, b, c].map(r => r.source_record_id), ['urn:x', 'urn:x' + ch, 'urn:x' + escaped]);
    for (const r of [a, b, c, permalink, opaque]) {
      assert.equal(r.payload.id, r.source_record_id);
      assert.equal(r.record_key, hash([source.source_id, 'id', r.source_record_id]));
      assert.equal(r.payload.title, 'Story');
    }
  });
}

test('XML whitespace alone cannot select a link or create an identifier', () => {
  for (const empty of ['', ' ', '\r\n\t', '&#9;&#10;&#13;']) {
    const [r] = rows(atom(entry(' id ', '<a:link href="other"/><a:link type="text/html" href="' + empty +
      '"/><a:content src="' + empty + '"/>')));
    assert.equal(r.payload.link, base + 'articles/other');
    assert.equal(r.payload.content_url, null);
    assert.equal(r.source_record_id, 'id');
    assert.equal(rows(rss(article(empty)))[0].source_record_id, null);
  }
  assert.throws(() => rows(atom(entry('&#160;'))), { code: 'CONTENT_INVALID', stage: 'feed' });
  assert.equal(rows(rss(item('<guid>&#160;</guid><link>other</link>')))[0].source_record_id, base + 'other');
});

test('nested XML and character references preserve URL boundaries without changing ordinary text trimming', () => {
  const [r] = rows(rss(item('<link> \n<![CDATA[\u00a0]]>a<b>b</b><?p why??>&#160; </link>' +
    '<description>&#160;Summary&#12288;</description>')));
  assert.equal(r.payload.link, base + '%C2%A0ab%C2%A0');
  assert.equal(r.payload.summary, 'Summary');
});

for (const field of ['rss link', 'rss guid', 'atom href', 'atom src']) {
  test('encoded URL length boundary / ' + field, () => {
    const doc = value => field === 'rss link' ? rss(article(value)) : field === 'rss guid' ? rss(item('<guid>' + value + '</guid>')) :
      atom(entry('id', field === 'atom href' ? '<a:link href="' + value + '"/>' : '<a:content src="' + value + '"/>'));
    const fixed = base + 'x'.repeat(8192 - base.length - 6);
    const [r] = rows(doc(fixed + '&#160;'));
    assert.equal(field === 'atom src' ? r.payload.content_url : r.payload.link, fixed + '%C2%A0');
    assert.throws(() => rows(doc(fixed + 'x&#160;')), { code: 'CONTENT_INVALID', stage: 'feed' });
  });
}

test('pause and resume retain distinct paths and deduplicate only the encoded equivalent', async () => {
  const data_dir = await mkdtemp(join(tmpdir(), 'feed-url-'));
  const pages = { '/first': '/story', '/second': '/story&#160;', '/repeat': '/story%C2%A0' };
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' }).end(rss(article(pages[req.url])));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const request = { schema_version: '4', source_id: source.source_id, seed_urls: Object.keys(pages).map(p => origin + p) };
    const pause = new AbortController(), events = [];
    for await (const e of collect(request, { data_dir, source, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir })));
    const done = events.at(-1).data;
    assert.equal(done.status, 'success');
    assert.equal(done.counts.records, 2);
    const file = await exportRun(done.run_id, { data_dir, format: 'json' });
    const output = JSON.parse(await readFile(join(data_dir, file.path), 'utf8'));
    assert.deepEqual(output, events.filter(e => e.type === 'record_committed').map(e => e.data));
    assert.deepEqual(output.map(r => r.source_record_id), [origin + '/story', origin + '/story%C2%A0']);
    assert.deepEqual(output.map(r => new URL(r.url).pathname), ['/first', '/second']);
    assert.deepEqual(hits, Object.keys(pages));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  }
});
