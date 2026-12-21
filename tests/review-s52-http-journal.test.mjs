import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, hash, pageSchema, readRun, resume, validateConfig } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
const server = createServer((req, res) => {
  hits.push(req.method);
  req.resume();
  if (req.url.startsWith('/move')) return res.writeHead(302, { location: '/item' }).end();
  res.writeHead(req.url.startsWith('/fail') ? 404 : 200, { 'content-type': 'application/json' });
  res.end(req.url.startsWith('/empty') ? '[]' : '{"status":200}');
});
let base, data_dir, marker;
before(async () => {
  data_dir = await mkdtemp(join(tmpdir(), 's52-journal-'));
  marker = join(data_dir, 'fixture.txt');
  await writeFile(marker, 'local-fixture-marker', { mode: 0o600 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(data_dir, { recursive: true, force: true });
});

async function setup(method, path, grant = false) {
  const endpoint = base + path;
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [endpoint] };
  const config = source({
    respect_robots_txt: false,
    http_request: method === 'POST' ? { method, endpoint, json: { page: 1 }, read_only: true, idempotent: true } : { method },
    extraction: { adapter: 'json', fields: { status: ['status'] }, required_fields: ['status'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 }
  });
  const options = { data_dir, source: config };
  if (grant) {
    config.credential_ref = { id: 'fixture', version: '1' };
    options.credential_manifest = join(data_dir, 'grant.json');
    await writeFile(options.credential_manifest, JSON.stringify({ ...config.credential_ref, source_id: 'fixture',
      method, url: endpoint, value_from: { file: marker } }));
  }
  return { request, options };
}

async function checkReaders(id, options) {
  const file = join(data_dir, 'runs', id, 'run.sqlite');
  const before = await readFile(file);
  await assert.rejects(readRun(id, { data_dir }), storage);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
  await assert.rejects(RunStore.retentionInfo(id, data_dir), storage);
  await assert.rejects(resume(id, options).next(), storage);
  assert.deepEqual(await readFile(file), before);
}

// Leave the request, request ID and event ordering intact. Both page copies
// agree, and an empty or failed page has no record to contradict the URL.
for (const [method, path] of [['POST', '/empty?'], ['POST', '/fail?'], ['POST', '/item?'],
  ['GET', '/empty?'], ['HEAD', '/fail?']]) {
  const grant = method !== 'POST';
  for (const fault of ['different target', 'status without URL', 'URL without status']) {
    test('S5.2 journal ' + (grant ? 'credentialed ' : '') + method + ' ' + path + ' ' + fault, async () => {
      const { request, options } = await setup(method, path, grant);
      const events = await Array.fromAsync(collect(request, options));
      const id = events[0].run_id;
      const event = events.find(e => e.type === 'page_result');
      assert.equal(event.data.final_url, base + path);
      assert.equal(event.data.validation, path === '/empty?' ? 'valid_empty' : path === '/fail?' ? 'not_run' : 'valid');
      assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
      const page = { ...event.data };
      if (fault === 'different target') page.final_url = page.final_url.slice(0, -1);
      if (fault === 'status without URL') page.final_url = null;
      if (fault === 'URL without status') page.http_status = null;
      pageSchema.parse(page);
      const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'));
      try {
        assert.equal(db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(page), page.request_id).changes, 1);
        assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify({ ...event, data: page }), event.seq).changes, 1);
      } finally { db.close(); }
      await checkReaders(id, options);
      assert.deepEqual(hits, [method]);
    });
  }
}

test('S5.2 pending POST must match the frozen endpoint before any attempt', async t => {
  const { request, options } = await setup('POST', '/item?');
  const config = { request, source: validateConfig(options.source), source_adapter: null };
  config.source.http_request.endpoint = base + '/item';
  const store = new RunStore();
  t.after(() => store.close());
  await assert.rejects(store.initialize(data_dir, { ...config, config_hash: hash(config), binding: 'fixture' }), storage);
  assert.deepEqual(hits, []);
});

for (const path of ['/empty?', '/fail?']) {
  test('S5.2 POST target mismatch rolls back before delivery ' + path, async t => {
    const { request, options } = await setup('POST', path);
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, records, batch, ...rest) {
      page.final_url = base + '/other';
      if (batch) batch.final_key = hash(['fixture', 'POST', page.final_url, hash(options.source.http_request.json)]);
      return commit.call(this, page, records, batch, ...rest);
    });
    const seen = [];
    await assert.rejects(async () => { for await (const e of collect(request, options)) seen.push(e); }, storage);
    hook.mock.restore();
    assert.equal(seen.at(-1).type, 'attempt_result');
    const id = seen[0].run_id;
    const state = await readRun(id, { data_dir });
    assert.equal(state.counts.pending_pages, 1);
    assert.equal(state.counts.records, 0);
    const rest = await Array.fromAsync(resume(id, options));
    const page = rest.find(e => e.type === 'page_result').data;
    assert.equal(page.final_url, path === '/empty?' ? base + path : null);
    assert.deepEqual(hits, path === '/empty?' ? ['POST', 'POST'] : ['POST']);
  });
}

for (const method of ['GET', 'HEAD', 'POST']) {
  test('S5.2 journal retains normal redirect handling for ' + method, async () => {
    const { request, options } = await setup(method, '/move');
    const events = await Array.fromAsync(collect(request, options));
    const page = events.find(e => e.type === 'page_result').data;
    if (method === 'POST') {
      assert.equal(page.error.code, 'POLICY_DENIED');
      assert.equal(page.final_url, null);
      assert.equal(page.http_status, null);
    } else {
      assert.equal(page.final_url, base + '/item');
      assert.equal(page.http_status, 200);
    }
    const id = events[0].run_id;
    assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, method === 'POST' ? 0 : 1);
  });
}
