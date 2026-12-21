import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, executeCleanup, exportRun, hash, planCleanup, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { atom, rss, feedSource } from './feed-fixture.mjs';

const source = feedSource({ respect_robots_txt: false });
const config = validateConfig(source);
const entry = body => atom('<a:entry><a:id>urn:a</a:id><a:title>A</a:title><a:updated>now</a:updated>' + body + '</a:entry>');
const item = body => rss('<item><title>A</title>' + body + '</item>');
const title = value => rss('<item><title>' + value + '</title></item>');
const parse = text => extract({ text, url: 'http://127.0.0.1/list', media_type: 'application/xml' }, config, 'feed');
const guid = id => '<guid isPermaLink="false">' + id + '</guid>';
const ambiguous = item(guid('one') + guid('two'));
const conflict = entry('<a:link href="/first" href="/last"/>');

for (const [label, xml] of Object.entries({
  'RSS identity': ambiguous,
  'RSS fallback link': item('<link>/first</link><link>/last</link>'),
  'Atom entry identity': entry('<a:id>urn:b</a:id>'),
  'Atom feed identity': atom('<a:id>urn:second</a:id>'),
  'aliased Atom identity': entry('<id xmlns="http://www.w3.org/2005/Atom">urn:a</id>'),
  'Atom content': entry('<a:content>body</a:content><a:content src="other"/>'),
  'external and inline Atom content': entry('<a:content src="external">silently lost</a:content>')
})) test('ambiguous feed rejects ' + label, () => {
  assert.throws(() => parse(xml), { code: 'CONTENT_INVALID' });
});

for (const [label, xml] of Object.entries({
  'link attribute': conflict,
  'same value twice': item('<x v="1" v="1"/>'),
  'two prefixes for one attribute': item('<x xmlns:a="urn:a" xmlns:b="urn:a" a:v="1" b:v="2"/>'),
  'repeated XML base': entry('<a:link xml:base="/a/" xml:base="/b/" href="child"/>'),
  'two namespace declarations': item('<x xmlns:a="urn:a" xmlns:a="urn:b"/>'),
  'mixed case entity': title('A&AMP;B'),
  'unknown entity with inherited name': title('&constructor;'),
  'uppercase hexadecimal marker': title('&#X41;'),
  'invalid element name': item('<a:b:c xmlns:a="urn:x"/>'),
  'invalid attribute name': item('<x xmlns:a="urn:x" a:b:c="value"/>'),
  'CDATA before root': '<![CDATA[ignored]]>' + item(''),
  'CDATA after root': item('') + '<![CDATA[]]>',
  'unsupported declaration': item('<!UNKNOWN note>')
})) test('feed XML rejects ' + label, () => {
  assert.throws(() => parse(xml), { code: 'PARSE_ERROR' });
});

test('text trims at the field boundary and preserves internal separators', () => {
  const [row] = parse(title('  Alpha<b> beta <i> gamma </i></b>delta  '));
  assert.equal(row.payload.title, 'Alpha beta  gamma delta');
});
test('XML references, CDATA and comments retain distinct meanings', () => {
  const [row] = parse(title('&amp;&lt;&gt;&quot;&apos;&#65;&#x1F642;<![CDATA[&AMP;]]><!--&AMP;-->'));
  assert.equal(row.payload.title, "&<>\"'A🙂&AMP;");
});
test('namespaces distinguish repeatable links, authors, categories and extensions', () => {
  const [row] = parse(entry('<id xmlns="urn:x">other</id><a:link rel="self" href="self"/>' +
    '<a:link type="text/html" href="story"/><a:category term="x"/><a:category term="y"/>' +
    '<a:author><a:name>A</a:name></a:author><a:author><a:name>B</a:name></a:author>' +
    '<x xmlns:n="urn:n" xmlns:m="urn:m" n:v="1" m:v="2" v="3"/><x v="4"/>'));
  assert.equal(row.source_record_id, 'urn:a');
  assert.equal(row.payload.link, 'http://127.0.0.1/articles/story');
  assert.deepEqual(row.payload.authors, ['A', 'B']);
  assert.deepEqual(row.payload.categories, ['x', 'y']);
});
test('XML attribute budget counts each element separately at 128 and 129', () => {
  const attrs = n => Array.from({ length: n }, (_, i) => ' k' + i + '="v"').join('');
  assert.equal(parse(item(('<x' + attrs(128) + '/>').repeat(2))).length, 1);
  assert.throws(() => parse(item('<x' + attrs(129) + '/>')), { code: 'BUDGET_EXCEEDED' });
});

let base, root;
const hits = [];
const documents = {
  '/first': item(guid('one')), '/next': item(guid('two')), '/no-id': item(''),
  '/bad-id': rss('<item><title>Valid prefix</title></item><item><title>A</title>' + guid('one') + guid('two') + '</item>'),
  '/bad-link': conflict
};
const server = createServer((req, res) => {
  hits.push(req.url);
  res.writeHead(200, { 'content-type': 'application/xml' }).end(documents[req.url]);
});
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-feed-fields-'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

async function run(paths, extraction = source.extraction, pause = false) {
  const request = { schema_version: '4', source_id: source.source_id, seed_urls: paths.map(path => base + path) };
  const stop = new AbortController(), events = [];
  for await (const event of collect(request, { data_dir: root, source: { ...source, extraction }, pause_signal: stop.signal })) {
    events.push(event);
    if (pause && event.type === 'page_result') stop.abort();
  }
  return events.at(-1).data;
}
async function exported(id) {
  const report = await exportRun(id, { data_dir: root, format: 'json' });
  return JSON.parse(await readFile(join(root, report.path), 'utf8'));
}

for (const [path, code] of [['/bad-id', 'CONTENT_INVALID'], ['/bad-link', 'PARSE_ERROR']]) {
  test('no prefix or overwritten value is published from ' + path, async () => {
    const start = hits.length;
    const summary = await run([path]);
    assert.equal(summary.status, 'failed');
    assert.equal(summary.errors[code], 1);
    assert.deepEqual(await exported(summary.run_id), []);
    assert.deepEqual(hits.slice(start), [path]);
  });
}
const mapped = { adapter: 'feed', fields: { external: 'id', alias: 'id', heading: 'title' } };
test('valid implicit, positional and configured IDs remain readable across resume', async () => {
  const paused = await run(['/first', '/no-id', '/next'], mapped, true);
  assert.equal(paused.lifecycle_state, 'paused');
  const events = await Array.fromAsync(resume(paused.run_id, { data_dir: root }));
  assert.equal(events.at(-1).data.status, 'success');
  assert.deepEqual((await exported(paused.run_id)).map(r => r.source_record_id), ['one', null, 'two']);
  const custom = await run(['/first'], { ...mapped, id_field: 'heading' });
  assert.equal((await exported(custom.run_id))[0].source_record_id, 'A');
  const hidden = await run(['/first'], { adapter: 'feed', fields: { heading: 'title' } });
  assert.equal((await exported(hidden.run_id))[0].source_record_id, 'one');
});

function edit(id, change) {
  const db = new DatabaseSync(join(root, 'runs', id, 'run.sqlite'));
  try {
    const row = db.prepare("SELECT seq,json FROM events WHERE json_extract(json,'$.type')='record_committed'").get();
    const event = JSON.parse(row.json), record = event.data;
    change(record);
    record.content_hash = hash(record.payload);
    record.record_key = hash([record.source_id, 'id', record.source_record_id]);
    db.prepare('UPDATE records SET json=?,record_key=?,content_hash=?').run(JSON.stringify(record), record.record_key, record.content_hash);
    db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), row.seq);
  } finally { db.close(); }
}
for (const [label, rule, change] of [
  ['default ID', source.extraction, row => { row.source_record_id = 'invented'; }],
  ['renamed ID', mapped, row => { row.source_record_id = 'invented'; }],
  ['second mapped ID', mapped, row => { row.payload.alias = 'invented'; }],
  ['missing mapped ID', mapped, row => { delete row.payload.external; }],
  ['positional fallback', mapped, row => { row.source_record_id = 'invented'; }]
]) test('export and removal reject disagreement with the feed ' + label, async () => {
  const { run_id } = await run([label === 'positional fallback' ? '/no-id' : '/first'], rule);
  edit(run_id, change);
  await assert.rejects(exported(run_id), { code: 'STORAGE_ERROR' });
  const options = { data_dir: root, run_ids: [run_id], retain_days: 0 };
  assert.equal((await planCleanup(options)).entries.find(e => e.run_id === run_id).reason, 'invalid_journal');
  assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
});
test('resume verifies mapped feed identity before repair or the next request', async () => {
  const { run_id } = await run(['/first', '/next'], mapped, true);
  edit(run_id, row => { row.source_record_id = 'invented'; });
  const path = join(root, 'runs', run_id, 'records.jsonl'), before = await readFile(path), count = hits.length;
  await assert.rejects(Array.fromAsync(resume(run_id, { data_dir: root })), { code: 'STORAGE_ERROR' });
  assert.deepEqual(await readFile(path), before);
  assert.equal(hits.length, count);
});
