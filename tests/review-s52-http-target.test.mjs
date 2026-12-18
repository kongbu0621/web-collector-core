import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, hash, readRun, resume, validateConfig } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

const hits = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  hits.push({ method: req.method, path: req.url, body });
  if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /\n');
  if (req.url === '/move') return res.writeHead(302, { location: '/item?' }).end();
  if (req.url.startsWith('/pause') && hits.filter(h => h.method === 'POST').length === 1)
    return res.writeHead(429, { 'retry-after': '0' }).end();
  res.setHeader('content-type', 'application/json');
  if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': req.url.endsWith('?') ? '42' : '0' }).end();
  res.end(JSON.stringify({ path: req.url, next: req.url === '/list' ? '?' : null }));
});
let base, data_dir;
before(async () => {
  data_dir = await mkdtemp(join(tmpdir(), 's52-target-'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(data_dir, { recursive: true, force: true });
});

const config = (method, endpoint) => source({
  http_request: method === 'POST' ? { method, endpoint, read_only: true, idempotent: true, json: { z: 0, a: '书' } } : { method },
  extraction: { adapter: 'json', fields: { value: [method === 'HEAD' ? 'content_length' : 'path'] }, required_fields: ['value'] },
  limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 }
});
const request = (...seed_urls) => ({ schema_version: '4', source_id: 'fixture', seed_urls });

for (const method of ['GET', 'HEAD', 'POST']) {
  for (const path of ['/?', '/item?', '/a%3Fb?', '/item', '/item??', '/item?x=%2f+&x=&']) {
    test('S5.2 HTTP forwards the exact target for ' + method + ' ' + path, async t => {
      const target = base + path;
      const backend = new ImpitBackend(validateConfig({ ...config(method, target), respect_robots_txt: false }));
      t.after(() => backend.close());
      await backend.start();
      const page = await backend.fetch(target, new AbortController().signal);
      assert.equal(page.status, 200);
      assert.equal(page.url, target);
      assert.deepEqual(hits, [{ method, path, body: method === 'POST' ? '{"a":"书","z":0}' : '' }]);
    });
  }
}

async function checkRun(events) {
  const id = events[0].run_id;
  const summary = events.at(-1).data;
  assert.equal(summary.status, 'success');
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  const pages = events.filter(e => e.type === 'page_result').map(e => e.data);
  assert.deepEqual(await readRun(id, { data_dir }), summary);
  const report = await exportRun(id, { data_dir, format: 'json' });
  assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), records);
  return { records, pages };
}

test('S5.2 GET pagination distinguishes an empty query from no query through export', async () => {
  const cfg = { ...config('GET'), discovery: { json_next_path: ['next'] } };
  const first = base + '/list';
  const events = await Array.fromAsync(collect(request(first), { source: cfg, data_dir }));
  const { pages, records } = await checkRun(events);
  assert.deepEqual(hits.map(h => h.path), ['/robots.txt', '/list', '/list?']);
  assert.deepEqual(pages.map(p => p.request_id), [first, first + '?'].map(url => hash(['fixture', 'GET', url])));
  assert.deepEqual(records.map(r => r.payload.value), ['/list', '/list?']);
});

test('S5.2 HEAD redirect uses the exact final target for metadata and record identity', async () => {
  const start = base + '/move', target = base + '/item?';
  const events = await Array.fromAsync(collect(request(start), { source: config('HEAD'), data_dir }));
  const { pages, records } = await checkRun(events);
  assert.deepEqual(hits.map(h => [h.method, h.path]), [['GET', '/robots.txt'], ['HEAD', '/move'], ['HEAD', '/item?']]);
  assert.equal(pages[0].request_id, hash(['fixture', 'HEAD', start]));
  assert.equal(pages[0].final_url, target);
  assert.equal(records[0].payload.value, '42');
  assert.equal(records[0].record_key, hash([hash(['fixture', 'HEAD', target]), 'url-position', target, 0]));
});

test('S5.2 POST keeps an empty query across deduplication, rate limit, resume and export', async () => {
  const endpoint = base + '/pause?', cfg = config('POST', endpoint);
  const events = await Array.fromAsync(collect(request(endpoint, endpoint), { source: cfg, data_dir }));
  assert.equal(events.at(-1).data.resumable, true);
  events.push(...await Array.fromAsync(resume(events[0].run_id, { data_dir })));
  const { pages, records } = await checkRun(events);
  const post = { method: 'POST', path: '/pause?', body: '{"a":"书","z":0}' };
  assert.deepEqual(hits.filter(h => h.method === 'POST'), [post, post]);
  const key = hash(['fixture', 'POST', endpoint, hash(cfg.http_request.json)]);
  assert.deepEqual(pages.map(p => p.request_id), [key]);
  assert.deepEqual(records.map(r => r.payload.value), ['/pause?']);
  assert.equal(records[0].record_key, hash([key, 'url-position', endpoint, 0]));
});

test('S5.2 POST rejects either direction of an empty-query mismatch before dispatch', async () => {
  for (const [endpoint, seed] of [['/item?', '/item'], ['/item', '/item?']]) {
    await assert.rejects(Array.fromAsync(collect(request(base + seed), { source: config('POST', base + endpoint), data_dir })),
      { code: 'CONFIG_INVALID' });
  }
  assert.deepEqual(hits, []);
});
