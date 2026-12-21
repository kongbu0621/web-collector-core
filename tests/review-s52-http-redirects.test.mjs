import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, hash, planCleanup, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
const server = createServer((req, res) => {
  hits.push(req.method);
  req.resume();
  if (req.url === '/robots.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nAllow: /\n');
  if (req.url === '/legacy') return res.writeHead(302, { location: '/fail' }).end();
  if (req.url.startsWith('/move')) return res.writeHead(302, { location: '/dir/../item%23?' }).end();
  res.writeHead(req.url.startsWith('/fail') ? 404 : 200, { 'content-type': 'application/json' });
  res.end(req.url.startsWith('/empty') ? '[]' : '{"status":200}');
});
let base;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function setup(t, method, path, max_redirects) {
  const data_dir = await mkdtemp(join(tmpdir(), 's52-redirect-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [base + path] };
  const config = source({
    respect_robots_txt: false,
    ...(method === 'implicit' ? {} : { http_request: { method } }),
    extraction: { adapter: 'json', fields: { status: ['status'] }, required_fields: ['status'] },
    limits: { max_redirects, min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 }
  });
  return { request, options: { data_dir, source: config } };
}

// Keep both page copies consistent and leave the original request and attempt
// intact. Empty and failed pages have no record to corroborate the address.
function replaceTarget(file, event, final_url) {
  const data = { ...event.data, final_url };
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(data), data.request_id).changes, 1);
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify({ ...event, data }), event.seq).changes, 1);
  } finally { db.close(); }
}

for (const [method, path] of [['implicit', '/empty?'], ['GET', '/fail?'], ['HEAD', '/fail?']]) {
  for (const [limit, fault, target] of [
    [0, 'other path', () => base + '/other'],
    [0, 'lost empty query', () => base + path.slice(0, -1)],
    [1, 'one request', () => base + '/other'],
    [1, 'relative', () => '/item'],
    [1, 'outside host', () => 'http://other.invalid/item'],
    [1, 'other protocol', () => 'ftp://127.0.0.1/item'],
    [1, 'unresolved path', () => base + '/dir/../item'],
    [1, 'fragment', () => base + '/item#x'],
    [1, 'two fragment delimiters', () => base + '/item##']
  ]) {
    test('S5.2 HTTP redirect journal rejects ' + method + ' ' + fault, async t => {
      const { request, options } = await setup(t, method, path, limit);
      // With robots there are enough logical requests for one redirect.
      // Isolate the URL checks from the request-count check.
      const robots = fault !== 'one request';
      options.source.respect_robots_txt = robots;
      const { data_dir } = options;
      const events = await Array.fromAsync(collect(request, options));
      const id = events[0].run_id, event = events.find(e => e.type === 'page_result');
      assert.equal(event.data.final_url, base + path);
      assert.equal(event.data.record_count, 0);
      assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
      const file = join(data_dir, 'runs', id, 'run.sqlite');
      replaceTarget(file, event, target());
      const snapshot = await readFile(file);
      await assert.rejects(readRun(id, { data_dir }), storage);
      await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
      await assert.rejects(RunStore.retentionInfo(id, data_dir), storage);
      await assert.rejects(resume(id, options).next(), storage);
      const entry = (await planCleanup({ data_dir, retain_days: 0 })).entries.find(e => e.run_id === id);
      assert.equal(entry.decision, 'protected');
      assert.equal(entry.reason, 'invalid_journal');
      assert.deepEqual(await readFile(file), snapshot);
      const wire = method === 'implicit' ? 'GET' : method;
      assert.deepEqual(hits, robots ? ['GET', wire] : [wire]);
    });
  }
}

for (const [method, path, limit, suffix] of [
  ['GET', '/empty?', 0, '/other'], ['HEAD', '/fail?', 0, '/fail'],
  ['GET', '/empty?', 1, '/dir/../item'], ['HEAD', '/fail?', 1, '/item#']
]) {
  test('S5.2 HTTP redirect commit rejects ' + method + ' ' + suffix, async t => {
    const { request, options } = await setup(t, method, path, limit);
    options.source.respect_robots_txt = true;
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, records, batch, ...rest) {
      page.final_url = base + suffix;
      if (batch) batch.final_key = hash(['fixture', method, page.final_url]);
      return commit.call(this, page, records, batch, ...rest);
    });
    const seen = [];
    await assert.rejects(async () => { for await (const e of collect(request, options)) seen.push(e); }, storage);
    hook.mock.restore();
    assert.equal(seen.at(-1).type, 'attempt_result');
    const id = seen[0].run_id;
    const state = await readRun(id, { data_dir: options.data_dir });
    assert.equal(state.counts.pending_pages, 1);
    assert.equal(state.counts.records, 0);
    const rest = await Array.fromAsync(resume(id, options));
    const page = rest.find(e => e.type === 'page_result').data;
    assert.equal(page.final_url, method === 'GET' ? base + path : null);
    assert.deepEqual(hits, method === 'GET' ? ['GET', 'GET', 'GET', 'GET'] : ['GET', 'HEAD']);
  });
}

for (const method of ['GET', 'HEAD']) {
  for (const limit of [0, 1]) {
    test('S5.2 HTTP redirect accepts real ' + method + ' with limit ' + limit, async t => {
      const { request, options } = await setup(t, method, '/move', limit);
      const events = await Array.fromAsync(collect(request, options));
      const id = events[0].run_id, page = events.find(e => e.type === 'page_result').data;
      assert.equal(page.final_url, limit ? base + '/item%23?' : null);
      assert.equal(page.http_status, limit ? 200 : null);
      if (!limit) assert.equal(page.error.code, 'REDIRECT_LIMIT');
      assert.deepEqual(await readRun(id, options), events.at(-1).data);
      assert.equal((await exportRun(id, { data_dir: options.data_dir, format: 'json' })).records, limit);
      assert.deepEqual(hits, limit ? [method, method] : [method]);
    });
  }
  test('S5.2 HTTP redirect accepts historical empty fragment for ' + method, async t => {
    const { request, options } = await setup(t, method, '/legacy', 1);
    const events = await Array.fromAsync(collect(request, options));
    const id = events[0].run_id, event = events.find(e => e.type === 'page_result');
    const file = join(options.data_dir, 'runs', id, 'run.sqlite');
    assert.equal(event.data.final_url, base + '/fail');
    replaceTarget(file, event, base + '/fail#');
    const snapshot = await readFile(file);
    assert.deepEqual(await readRun(id, options), events.at(-1).data);
    assert.deepEqual(await readFile(file), snapshot);
    assert.deepEqual(hits, [method, method]);
  });
}

for (const restart of [false, true]) {
  test('S5.2 HTTP redirect commit rejects reuse of a previous request, restart=' + restart, async t => {
    const { request, options } = await setup(t, 'GET', '/empty?first', 1);
    request.seed_urls.push(base + '/empty?second');
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, records, batch, ...rest) {
      if (page.url.endsWith('?second')) {
        page.final_url = base + '/other';
        batch.final_key = hash(['fixture', 'GET', page.final_url]);
      }
      return commit.call(this, page, records, batch, ...rest);
    });
    const seen = [];
    const pause = new AbortController();
    const iterator = collect(request, { ...options, pause_signal: pause.signal });
    if (restart) {
      for await (const event of iterator) {
        seen.push(event);
        if (event.type === 'page_result') pause.abort();
      }
      assert.equal(seen.at(-1).type, 'run_paused');
      assert.deepEqual(hits, ['GET']);
    }
    await assert.rejects(async () => {
      for await (const event of restart ? resume(seen[0].run_id, options) : iterator) seen.push(event);
    }, storage);
    hook.mock.restore();
    assert.equal(seen.at(-1).type, 'attempt_result');
    const id = seen[0].run_id;
    const state = await readRun(id, { data_dir: options.data_dir });
    assert.equal(state.counts.network_requests, 2);
    assert.equal(state.counts.succeeded_pages, 1);
    assert.equal(state.counts.pending_pages, 1);
    const rest = await Array.fromAsync(resume(id, options));
    assert.equal(rest.find(e => e.type === 'page_result').data.final_url, request.seed_urls[1]);
    assert.equal(rest.at(-1).data.counts.succeeded_pages, 2);
    assert.deepEqual(hits, ['GET', 'GET', 'GET']);
  });
}
