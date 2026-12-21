import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, loadAdapterRegistry, planCleanup, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { hash } from '../dist/contracts/hash.js';
import { discoverySource, jsonExtraction } from './discovery-fixture.mjs';
import { adapterManifest, pluginSource } from './plugin-fixture.mjs';

let root, base, registry;
const hits = [];
const next = { '/a': '/b', '/b': '/a', '/c': '/d', '/d': '/e', '/e': '/c',
  '/one': '/end', '/two': '/end', '/end': '/last', '/self': '/self', '/final': '/other', '/other': '/final' };
const links = { '/list': ['/a', '/b'], '/left': ['/right'], '/right': ['/left'], '/last': ['/one', '/two'] };
const server = createServer((req, res) => {
  const path = req.url;
  hits.push(path);
  if (path === '/redirect') return res.writeHead(302, { location: '/final' }).end();
  if (path.startsWith('/json')) {
    res.setHeader('content-type', 'application/json');
    if (path === '/json-many' || path === '/json-changed') {
      const items = Array.from({ length: 128 }, (_, i) => ({ id: String(i), value: i }));
      if (path === '/json-changed') items[0].value = -1;
      return res.end(JSON.stringify({ items }));
    }
    const cursor = path.endsWith('0') ? 1 : 0;
    return res.end(JSON.stringify({ kind: 'listing', items: [{ id: path }], details: [], cursor, next: '?p=' + cursor }));
  }
  res.setHeader('content-type', 'text/html');
  const anchor = (cls, url) => '<a class="' + cls + '" href="' + url + '">go</a>';
  res.end('<h1>' + path + '</h1>' + (next[path] ? anchor('next', next[path]) : '') +
    (links[path] ?? []).map(url => anchor('detail', url)).join(''));
});
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-pagination-'));
  registry = await loadAdapterRegistry(await adapterManifest(join(root, 'adapter')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const html = discoverySource({ respect_robots_txt: false, discovery: { next_selector: '.next', link_selectors: ['.detail'] } });
async function run(paths, { source = html, pauses = 0, leavePaused = false } = {}) {
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: paths.map(path => base + path) };
  const start = hits.length, pages = [];
  let summary;
  for (let turn = 0; ; turn++) {
    const pause = new AbortController();
    const options = { data_dir: root, pause_signal: pause.signal, adapter_registry: registry };
    const stream = turn ? resume(summary.run_id, options) : collect(request, { ...options, source });
    for await (const event of stream) {
      if (event.type === 'page_result') {
        pages.push(event.data);
        if (turn < pauses) pause.abort();
      }
      summary = event.data;
    }
    if (turn >= pauses) break;
    assert.equal(summary.lifecycle_state, 'paused');
    if (leavePaused) break;
  }
  return { summary, pages, requests: hits.slice(start) };
}

async function check(result, expected, duplicates, loops = 1) {
  const { summary, pages, requests } = result;
  assert.deepEqual(requests.toSorted(), expected.toSorted());
  assert.equal(summary.status, loops ? 'partial' : 'success');
  assert.equal(summary.stop_reason, loops ? 'pagination_loop' : 'queue_exhausted');
  assert.equal(summary.coverage, loops ? 'capped' : 'complete');
  assert.equal(summary.discovery.duplicates, duplicates);
  assert.equal(summary.discovery.pagination_loops, loops);
  assert.equal(pages.filter(page => page.discovery.pagination_loops === 1).length, loops);
  assert.equal(summary.counts.succeeded_pages, pages.length);
  assert.deepEqual(await readRun(summary.run_id, { data_dir: root }), summary);
  await exportRun(summary.run_id, { data_dir: root, format: 'jsonl' });
}

for (const paths of [['/a', '/b'], ['/b', '/a'], ['/e', '/d', '/c']]) {
  test('a loop inside the initial queue ' + paths.join(' '), async () => {
    await check(await run(paths), paths, paths.length - 1);
  });
}
test('a duplicate next before a new job survives two pauses', async () => {
  await check(await run(['/c', '/d'], { pauses: 2 }), ['/c', '/d', '/e'], 1);
});
test('a newly enqueued next before a duplicate survives two pauses', async () => {
  await check(await run(['/c', '/e'], { pauses: 2 }), ['/c', '/d', '/e'], 1);
});
test('ordinary links can enqueue both ends of a later pagination cycle', async () => {
  await check(await run(['/list'], { pauses: 2 }), ['/list', '/a', '/b'], 1);
});
test('two disjoint cycles each close once', async () => {
  const paths = ['/a', '/c', '/b', '/d', '/e'];
  await check(await run(paths), paths, 3, 2);
});
test('a redirected ancestor is recognized before fetching its final URL again', async () => {
  await check(await run(['/redirect', '/other'], { pauses: 1 }), ['/redirect', '/final', '/other'], 1);
});
test('converging chains and ordinary back links do not form a pagination loop', async () => {
  await check(await run(['/one', '/two'], { pauses: 2 }), ['/one', '/two', '/end', '/last'], 3, 0);
});
test('bidirectional detail links are ordinary duplicates', async () => {
  await check(await run(['/left', '/right']), ['/left', '/right'], 2, 0);
});
test('repeated seeds and a single chain still close once', async () => {
  await check(await run(['/a', '/a'], { pauses: 1 }), ['/a', '/b'], 0);
});
test('self pagination does not need a second request', async () => {
  await check(await run(['/self']), ['/self'], 0);
});
for (const [label, source] of [
  ['JSON next', discoverySource({ respect_robots_txt: false, extraction: jsonExtraction, discovery: { json_next_path: ['next'] } })],
  ['JSON cursor zero', discoverySource({ respect_robots_txt: false, extraction: jsonExtraction, discovery: { json_cursor: { path: ['cursor'], parameter: 'p' } } })],
  ['adapter next', pluginSource({ respect_robots_txt: false })]
]) test(label + ' preserves pagination between seeds across a restart', async () => {
  const paths = ['/json?p=0', '/json?p=1'];
  await check(await run(paths, { source, pauses: 1 }), paths, 1);
});

for (const change of ['missing', 'foreign', 'self', 'orphan', 'wrong count', 'checksum']) {
  test('an inconsistent stored pagination edge blocks recovery, export and removal: ' + change, async () => {
    const { summary: { run_id } } = await run(['/a', '/b'], { pauses: 1, leavePaused: true });
    const folder = join(root, 'runs', run_id);
    const db = new DatabaseSync(join(folder, 'run.sqlite'));
    try {
      const { id } = db.prepare('SELECT id FROM jobs WHERE position=0').get();
      const key = 'pagination_next:' + id;
      const put = db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)');
      if (change === 'missing') {
        db.prepare('DELETE FROM meta WHERE key=?').run(key);
        put.run('pagination_next_count', '1');
      } else if (change === 'wrong count') put.run('pagination_next_count', '2');
      else {
        const from = change === 'orphan' ? 'f'.repeat(64) : id;
        const other = db.prepare('SELECT id FROM jobs WHERE position=1').get().id;
        const target = change === 'self' ? id : change === 'foreign' ? 'f'.repeat(64) : other;
        const checksum = change === 'checksum' ? '0'.repeat(64) : hash([from, target]);
        db.prepare('DELETE FROM meta WHERE key=?').run(key);
        put.run('pagination_next:' + from, JSON.stringify({ target, checksum }));
        put.run('pagination_next_count', '1');
      }
    } finally { db.close(); }
    const output = join(folder, 'records.jsonl'), prior = await readFile(output), start = hits.length;
    await assert.rejects(exportRun(run_id, { data_dir: root, format: 'jsonl' }), { code: 'STORAGE_ERROR' });
    const plan = await planCleanup({ data_dir: root, run_ids: [run_id], retain_days: 0 });
    assert.equal(plan.entries.find(entry => entry.run_id === run_id).reason, 'active_or_resumable');
    await assert.rejects(async () => {
      for await (const event of resume(run_id, { data_dir: root })) assert.fail(event.type);
    }, { code: 'STORAGE_ERROR' });
    assert.equal(hits.length, start);
    assert.deepEqual(await readFile(output), prior);
  });
}

test('cleanup protects a completed journal with missing pagination evidence', async () => {
  const { summary: { run_id } } = await run(['/a', '/b']);
  const db = new DatabaseSync(join(root, 'runs', run_id, 'run.sqlite'));
  try {
    db.exec("DELETE FROM meta WHERE key GLOB 'pagination_next:*'");
    db.exec("INSERT OR REPLACE INTO meta VALUES ('pagination_next_count', '1')");
  } finally { db.close(); }
  const plan = await planCleanup({ data_dir: root, run_ids: [run_id], retain_days: 0 });
  assert.equal(plan.entries.find(entry => entry.run_id === run_id).reason, 'invalid_journal');
});

test('page deduplication reads keys linearly and keeps the first occurrence of each version', async t => {
  const commit = RunStore.prototype.commitPage;
  let reads = 0;
  t.mock.method(RunStore.prototype, 'commitPage', function (page, records, ...rest) {
    const observed = records.map(row => ({ ...row, get record_key() { reads++; return row.record_key; } }));
    return commit.call(this, page, observed, ...rest);
  });
  const source = discoverySource({ respect_robots_txt: false, extraction: jsonExtraction });
  const { summary, pages } = await run(['/json-many', '/json-changed'], { source, pauses: 1 });
  assert.deepEqual(pages.map(page => page.record_count), [128, 128]);
  assert.equal(summary.counts.records, 129);
  const records = await readFile(join(root, summary.output.records), 'utf8');
  const values = records.trim().split('\n').map(line => JSON.parse(line).payload.value);
  assert.deepEqual(values, [...Array.from({ length: 128 }, (_, i) => i), -1]);
  assert.ok(reads > 0 && reads < 16 * 256, 'record key reads: ' + reads);
});
