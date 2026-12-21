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
const entry = (id, title = 'Story', more = '') => '<a:entry><a:id>' + id + '</a:id><a:title>' + title +
  '</a:title><a:updated>now</a:updated>' + more + '</a:entry>';
const item = (id, title = 'Story') => '<item><guid isPermaLink="false">' + id + '</guid><title>' + title + '</title></item>';
const malformed = { code: 'PARSE_ERROR', stage: 'feed' };
const invalid = { code: 'CONTENT_INVALID', stage: 'feed' };
const pi = '<?note why??>';
const wrapped = text => pi + text + '<?end?>';

for (const count of [0, 1, 2, 3, 4, 31, 32]) {
  const marker = '<?note data' + '?'.repeat(count) + '?>';
  for (const [name, document] of [['Atom', id => atom(entry(id))], ['RSS', id => rss(item(id))]]) {
    test(name + ' preserves identity after instruction data ending in ' + count + ' question marks', () => {
      const [plain] = records(document('AB&amp;C'));
      for (const suffix of ['', '<?next?>']) {
        const [r] = records(document('A' + marker + 'B&amp;' + suffix + 'C'));
        assert.equal(r.source_record_id, 'AB&C');
        assert.equal(r.record_key, plain.record_key);
        assert.equal(r.content_hash, plain.content_hash);
      }
    });
  }
}

for (const target of ['xml-stylesheet', 'XML.more', '_', '审阅', 'a\u0300', 'x-2.0', 'a·z', '\u{10000}', '\u{effff}']) {
  test('legal instruction target ' + target, () => {
    const instruction = '<?' + target + '\t<fake &bad; "]]>"??>';
    const doc = instruction + atom(entry('id', 'A' + instruction + 'B')) + instruction;
    assert.equal(records(doc)[0].payload.title, 'AB');
  });
}

for (const target of ['', ' name', '9n', '.x', '-x', 'x:y', 'x:', 'a?b', 'n!', 'a/b', '\u0300a', 'a\u00a0b',
  '\u{f0000}', 'XML', 'XmL', 'xml']) {
  test('reject invalid or reserved instruction target ' + JSON.stringify(target), () => {
    const markup = '<?' + target + ' data?>';
    assert.throws(() => records(atom(entry('A' + markup + 'B'))), malformed);
    assert.throws(() => records(rss(markup)), malformed);
  });
}

const declaration = '<?xml version="1.0"?>';
for (const start of [declaration, '\ufeff' + declaration, "<?xml\tversion = '1.0'\r\nencoding='UTF-8' standalone = \"no\" ?>",
  '<?xml version="1.0" standalone="yes"?>', '<?xml version="1.0" encoding="ISO_8859-1"?>']) {
  test('XML declaration at start / ' + JSON.stringify(start), () => {
    assert.equal(records(start + atom(entry('A')))[0].source_record_id, 'A');
  });
}
for (const start of [' ' + declaration, '<!--x-->' + declaration, pi + declaration, declaration + declaration, '<?xml?>',
  '<?XML version="1.0"?>', '<?xml encoding="UTF-8"?>', '<?xml version="1.0\'?>', '<?xml version="2.0"?>',
  '<?xml version="1.0" version="1.0"?>', '<?xml version="1.0" encoding="8bit"?>',
  '<?xml version="1.0" standalone="no" encoding="UTF-8"?>', '<?xml version="1.0" standalone="true"?>']) {
  test('invalid or misplaced declaration / ' + start, () => assert.throws(() => records(start + atom('')), malformed));
}

for (const text of ['< x/>', '<\tx/>', '<x></ x>', '<x></\rx>', '< ?ok?>', '< !--x-->', '< /x>']) {
  test('reject whitespace in markup opener ' + JSON.stringify(text), () => {
    assert.throws(() => records(rss(item('A', text))), malformed);
  });
}

test('a processing instruction cannot hide another title, identity or malformed XML', () => {
  const doc = atom(entry('ok') + entry('a', 'One' + wrapped('</a:title><a:title>Two')));
  const onlyId = validateConfig(feedSource({ extraction: { adapter: 'feed', fields: { key: 'id' } } }));
  assert.throws(() => records(doc), invalid);
  assert.throws(() => records(doc, onlyId), invalid);
  assert.throws(() => records(rss(item('one' + wrapped('</guid><guid isPermaLink="false">two')))), invalid);
  assert.throws(() => records(atom(entry('a', wrapped('&bad;')))), malformed);
  assert.throws(() => records(atom(entry('a', wrapped('<unclosed>')))), malformed);
});

test('processing instructions preserve entry boundaries, alternate links and inline XML', () => {
  const extra = wrapped('<a:link href="story"/>') +
    '<a:content type="application/xml"><x>' + wrapped('<b k="1"/>') + '</x></a:content>';
  const [a, b] = records(atom(entry('A', 'First', extra) + wrapped(entry('B', 'Second'))));
  assert.equal(a.payload.link, 'http://127.0.0.1/articles/story');
  assert.equal(a.payload.content, '<x><b k="1"></b></x>');
  assert.equal(b.source_record_id, 'B');
});

test('instruction-like literals are preserved and text boundaries stay separate', () => {
  const [r] = records(rss(item('A', '<![CDATA[<?xml?>]]><!--<?bad:pi?>-->]]' + pi + '>&lt;?x?>')));
  assert.equal(r.payload.title, '<?xml?>]]><?x?>');
  assert.throws(() => records(atom(entry('A', 'T', '<a:category term="<?note?>"/>'))), malformed);
});

test('resume exports complete IDs and omits all records on malformed or ambiguous pages', async () => {
  const data_dir = await mkdtemp(join(tmpdir(), 'feed-instructions-'));
  const hits = [];
  const pages = {
    '/first': atom(entry('A' + wrapped('1'))),
    '/broken': rss(item('prefix') + item('B', wrapped('&bad;'))),
    '/duplicate': atom(entry('other') + entry('B', 'A' + wrapped('</a:title><a:title>B'))),
    '/end': rss(item('C' + pi + '3'))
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
    for await (const e of collect(request, { data_dir, source, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir })));
    const done = events.at(-1).data;
    assert.equal(done.status, 'partial');
    assert.equal(done.errors.PARSE_ERROR, 1);
    assert.equal(done.errors.CONTENT_INVALID, 1);
    assert.equal(done.counts.records, 2);
    const file = await exportRun(done.run_id, { data_dir, format: 'json' });
    const rows = JSON.parse(await readFile(join(data_dir, file.path), 'utf8'));
    assert.deepEqual(rows, events.filter(e => e.type === 'record_committed').map(e => e.data));
    assert.deepEqual(rows.map(r => r.source_record_id), ['A1', 'C3']);
    for (const r of rows) assert.equal(r.record_key, hash([source.source_id, 'id', r.payload.id]));
    assert.deepEqual(hits, Object.keys(pages));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  }
});
