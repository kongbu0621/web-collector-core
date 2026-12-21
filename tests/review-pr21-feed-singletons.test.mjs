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
const ns = 'http://www.w3.org/2005/Atom';
const invalid = { code: 'CONTENT_INVALID', stage: 'feed' };
const entry = (body, id = 'urn:story') => '<a:entry><a:id>' + id + '</a:id>' + body + '</a:entry>';
const item = body => '<item>' + body + '</item>';
const title = '<a:title>Story</a:title>', updated = '<a:updated>now</a:updated>';
const author = body => '<a:author>' + body + '</a:author>';
const origin = body => '<a:source>' + body + '</a:source>';
const own = author('<a:name>Own</a:name>');
const byTitle = { adapter: 'feed', fields: { key: 'title' }, id_field: 'key' };
const mapped = validateConfig(feedSource({ extraction: byTitle }));

for (const [field, body] of Object.entries({
  title: pair => atom(entry(pair + updated)),
  updated: pair => atom(entry(title + pair)),
  published: pair => atom(entry(title + updated + pair)),
  summary: pair => atom(entry(title + updated + pair)),
  name: pair => atom(entry(title + updated + author(pair))),
})) {
  for (const [before, after] of [['Draft', 'Published'], ['Published', 'Draft'], ['Same', 'Same'], ['Nonempty', '']]) {
    test('Atom entry has a single ' + field + ' / ' + before + ' then ' + after, () => {
      const pair = '<a:' + field + '>' + before + '</a:' + field + '>' +
        '<' + field + ' xmlns="' + ns + '">' + after + '</' + field + '>';
      assert.throws(() => records(body(pair)), invalid);
      assert.throws(() => records(body(pair), mapped), invalid);
    });
  }
}

for (const field of ['title', 'description', 'pubDate']) {
  for (const [a, b] of [['First', 'Last'], ['Last', 'First'], ['A', 'A'], ['A', '']]) {
    test('RSS item has a single ' + field + ' / ' + a + ' then ' + b, () => {
      const pair = [a, b].map(v => '<' + field + '>' + v + '</' + field + '>').join('');
      const doc = rss(item((field === 'title' ? '' : '<title>Story</title>') + pair));
      assert.throws(() => records(doc), invalid);
      assert.throws(() => records(doc, mapped), invalid);
    });
  }
}

for (const withItem of [false, true]) {
  for (const field of ['title', 'link', 'description']) {
    test('RSS channel duplicates / ' + field + ' with item ' + withItem, () => {
      const extra = '<' + field + '>Extra</' + field + '>';
      assert.throws(() => records(rss(extra + (withItem ? item('<title>T</title>') : ''))), invalid);
    });
  }
  for (const field of ['title', 'updated']) {
    test('Atom feed duplicates / ' + field + ' with item ' + withItem, () => {
      const extra = '<b:' + field + ' xmlns:b="' + ns + '">Extra</b:' + field + '>';
      assert.throws(() => records(atom(extra + (withItem ? entry(title + updated) : ''))), invalid);
    });
  }
}

const twoNames = author('<a:name>One</a:name><a:name>Two</a:name>');
for (const [label, doc] of Object.entries({
  'empty feed': atom(twoNames),
  'feed used': atom(twoNames + entry(title + updated)),
  'feed overridden': atom(twoNames + entry(title + updated + own)),
  'source used': atom(entry(title + updated + origin(twoNames))),
  'source overridden': atom(entry(title + updated + origin(twoNames) + own)),
  'second author': atom(entry(title + updated + own + twoNames))
})) test('duplicate names in a single author / ' + label, () => assert.throws(() => records(doc), invalid));

test('Atom distinguishes repeated authors, alternate links, nested metadata and foreign names', () => {
  const fields = title + updated + '<a:summary>A</a:summary><a:published>yesterday</a:published>';
  const doc = atom(entry(fields + fields.replaceAll('a:', '') + '<other>' + fields + '</other>' +
    origin(title + updated + own) + own + author('<name>Foreign</name><a:name>Second</a:name>') +
    '<a:link href="pdf"/><a:link type="text/html" href="html"/><a:category term="1"/><a:category term="2"/>'));
  const [r] = records(doc);
  assert.deepEqual(r.payload.authors, ['Own', 'Second']);
  assert.deepEqual(r.payload.categories, ['1', '2']);
  assert.equal(r.payload.link, 'http://127.0.0.1/articles/html');
  assert.equal(r.payload.summary, 'A');
  assert.equal(r.payload.published, 'yesterday');
  assert.equal(records(doc, mapped)[0].source_record_id, 'Story');
});

test('RSS distinguishes channel, item and extension fields and keeps repeated lists', () => {
  const doc = rss('<image><title>Logo</title><link>/logo</link></image>' + item(
    '<title>Story</title><description>Summary</description><pubDate>Today</pubDate>' +
    '<d:title>Extension</d:title><d:description>Other</d:description><d:date>Yesterday</d:date>' +
    '<c:encoded>Full</c:encoded><d:creator>One</d:creator><d:creator>Two</d:creator>' +
    '<category>First</category><category>Last</category>'));
  const [r] = records(doc);
  assert.equal(r.payload.content, 'Full');
  assert.equal(r.payload.summary, 'Summary');
  assert.equal(r.payload.published, 'Today');
  assert.deepEqual(r.payload.authors, ['One', 'Two']);
  assert.deepEqual(r.payload.categories, ['First', 'Last']);
  assert.equal(records(doc, mapped)[0].source_record_id, 'Story');
});

test('an empty author blocks fallback and inherited author arrays are independent', () => {
  const [a, b, c] = records(atom(entry(title + updated, 'a') + entry(title + updated, 'b') +
    entry(title + updated + origin(author('')), 'c')));
  a.payload.authors.push('Extra');
  assert.deepEqual(b.payload.authors, ['Feed Author']);
  assert.deepEqual(c.payload.authors, []);
});

test('resume rejects both ambiguous pages atomically and exports only the valid mapped IDs', async () => {
  const data_dir = await mkdtemp(join(tmpdir(), 'feed-singletons-'));
  const hits = [];
  const pages = {
    '/first': atom(entry(title + updated)),
    '/atom': atom(entry('<a:title>Prefix</a:title>' + updated, 'prefix') +
      entry(title + '<a:title>Other</a:title>' + updated)),
    '/rss': rss(item('<title>Prefix</title>') + item('<title>Other</title><title>Story</title>')),
    '/last': rss(item('<title>End</title>'))
  };
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/xml' }).end(pages[req.url]);
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = { schema_version: '4', source_id: source.source_id, seed_urls: Object.keys(pages).map(p => base + p) };
    const pause = new AbortController(), events = [];
    for await (const e of collect(request, { data_dir, source: { ...source, extraction: byTitle }, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir })));
    const done = events.at(-1).data;
    assert.equal(done.status, 'partial');
    assert.equal(done.errors.CONTENT_INVALID, 2);
    assert.equal(done.counts.records, 2);
    const file = await exportRun(done.run_id, { data_dir, format: 'json' });
    const rows = JSON.parse(await readFile(join(data_dir, file.path), 'utf8'));
    assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
    assert.deepEqual(rows.map(r => r.source_record_id), ['Story', 'End']);
    for (const r of rows) assert.equal(r.record_key, hash([source.source_id, 'id', r.payload.key]));
    assert.deepEqual(hits, Object.keys(pages));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  }
});
