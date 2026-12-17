import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, hash, readRun, validateConfig } from '../dist/index.js';
import { ImpitBackend, statusError } from '../dist/backends/impit.js';
import { HttpExchange } from '../dist/backends/http-exchange.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/item';
const head = { method: 'HEAD' };
const extraction = { adapter: 'json', fields: { status: ['status'], type: ['content_type'],
  bytes: ['content_length'], modified: ['last_modified'] }, required_fields: ['status'] };

async function request(t, response, spec = head, signal = new AbortController().signal) {
  const config = validateConfig(source({ http_request: spec, extraction, respect_robots_txt: false }));
  const backend = new ImpitBackend(config);
  backend.proxy.start = backend.proxy.close = async () => {};
  await backend.start();
  t.after(() => backend.close());
  backend.client = { fetch: async (input, options) => {
    assert.equal(input, url);
    assert.equal(options.method, spec.method);
    return response;
  } };
  return backend.fetch(url, signal, true, 1);
}

function reply(status, headers = {}, release = () => {}) {
  const body = {
    getReader() { throw new Error('No reader available for HEAD'); },
    async cancel() { await release(); }
  };
  return { status, headers: new Headers(headers), body };
}

for (const [status, code] of [[200, null], [204, null], [205, null], [304, 'HTTP_ERROR'],
  [401, 'AUTH_REQUIRED'], [403, 'POLICY_DENIED'], [404, 'HTTP_ERROR'], [429, 'RATE_LIMITED'], [503, 'HTTP_ERROR']]) {
  test('S5.2 HEAD ' + status + ' keeps the header decision and releases the unused stream once', async t => {
    const response = reply(status, { 'retry-after': '0', 'content-length': '987654321' });
    const reader = t.mock.method(response.body, 'getReader');
    const cancel = t.mock.method(response.body, 'cancel');
    const page = await request(t, response);
    const error = statusError(page);
    assert.equal(page.status, status);
    assert.equal(error?.code ?? null, code);
    if (error) assert.equal(error.retryable, status === 503 || status === 429);
    if (status === 429) assert.equal(error.retry_after_ms, 0);
    if (!error) assert.deepEqual(JSON.parse(page.text), {
      status, content_type: null, content_length: '987654321', last_modified: null
    });
    assert.equal(reader.mock.callCount(), 0);
    assert.equal(cancel.mock.callCount(), 1);
  });
}

test('S5.2 HEAD distinguishes empty headers, zero length and missing values', async t => {
  const page = await request(t, { status: 200, headers: new Headers({ 'content-type': '', 'content-length': '0' }),
    body: new ReadableStream({ start(controller) { controller.close(); } }) });
  assert.deepEqual(JSON.parse(page.text), { status: 200, content_type: '', content_length: '0', last_modified: null });
});

for (const method of ['HEAD', 'GET', 'POST']) {
  test('S5.2 ' + method + ' applies the byte limit only to a consumed body', async t => {
    const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('12')); controller.close(); } });
    const spec = method === 'POST' ? { method, endpoint: url, json: { q: 1 }, read_only: true, idempotent: true } : { method };
    const page = request(t, { status: 200, headers: new Headers(), body }, spec);
    if (method === 'HEAD') assert.equal((await page).status, 200);
    else await assert.rejects(page, { code: 'CONTENT_TOO_LARGE' });
    assert.equal(body.locked, false);
  });
}

test('S5.2 HEAD cleanup failure cannot turn a rejection into success or hide a storage failure', async t => {
  const fail = () => { throw new Error('release failed'); };
  await assert.rejects(request(t, reply(200, {}, fail)), { code: 'INTERNAL_ERROR' });
  const rejected = await request(t, reply(503, {}, fail));
  assert.equal(statusError(rejected).code, 'HTTP_ERROR');
  await assert.rejects(request(t, reply(503, {}, () => { throw new CollectorError('STORAGE_ERROR', 'fixture', 'failed'); })),
    { code: 'STORAGE_ERROR' });
});

test('S5.2 HEAD caller cancellation during stream release prevents acceptance', async t => {
  const controller = new AbortController();
  const response = reply(200, {}, () => controller.abort());
  await assert.rejects(request(t, response, head, controller.signal), { code: 'CANCELLED' });
});

test('S5.2 only robots GET reads bytes across a real HEAD redirect, commit and export', async t => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push([req.method, req.url]);
    if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /\n');
    if (req.url === '/move') return res.writeHead(302, { location: '/item' }).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=invalid', 'content-length': '987654321',
      'content-encoding': 'gzip', 'last-modified': 'Fri, 01 Jan 2021 00:00:00 GMT' }).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const data_dir = await mkdtemp(join(tmpdir(), 's52-head-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const read = t.mock.method(HttpExchange.prototype, 'read');
  const config = source({ http_request: head, extraction, limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [base + '/move'] },
    { source: config, data_dir }));
  assert.equal(events.at(-1).data.status, 'success');
  const page = events.find(e => e.type === 'page_result').data;
  const record = events.find(e => e.type === 'record_committed').data;
  assert.equal(page.request_id, hash(['fixture', 'HEAD', base + '/move']));
  const finalUrl = base + '/item';
  assert.equal(record.record_key, hash([hash(['fixture', 'HEAD', finalUrl]), 'url-position', finalUrl, 0]));
  assert.deepEqual(record.payload, { status: 200, type: 'text/html; charset=invalid', bytes: '987654321',
    modified: 'Fri, 01 Jan 2021 00:00:00 GMT' });
  const id = events[0].run_id;
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  const report = await exportRun(id, { data_dir, format: 'json' });
  assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), [record]);
  assert.deepEqual(hits, [['GET', '/robots.txt'], ['HEAD', '/move'], ['HEAD', '/item']]);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(read.mock.calls[0].arguments[0].headers.get('content-encoding'), null);
});
