import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { collect, exportRun, hash, readRun, validateConfig } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

const high = Buffer.from(Array.from({ length: 128 }, (_, i) => i + 128)).toString('latin1');
const text = '{"title":"雪 café"}';

// Write literal HTTP bytes. Using the same header encoder as the proxy would
// leave it ambiguous which side changed the field value.
async function site(t, reply) {
  const hits = [];
  const server = createServer(async req => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push([req.method, req.url, Buffer.concat(chunks).toString()]);
    const { status = 200, headers, body = Buffer.alloc(0), hold } = reply(req);
    const head = ['HTTP/1.1 ' + status + ' Test', 'Connection: close', ...headers, '', ''].join('\r\n');
    req.socket.write(Buffer.from(head, 'latin1'));
    if (!hold) req.socket.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { url: 'http://127.0.0.1:' + server.address().port + '/item', hits };
}

function config(method, endpoint) {
  return source({ respect_robots_txt: false, http_request: method === 'POST'
    ? { method, endpoint, json: { q: '书' }, read_only: true, idempotent: true } : { method },
    extraction: { adapter: 'json', fields: { type: ['content_type'], info: [] }, required_fields: ['type'], id_field: 'type' },
    limits: { min_interval_ms: 0, http_timeout_ms: 3000, run_timeout_ms: 30000 } });
}

async function fetchPage(t, method, url) {
  const backend = new ImpitBackend(validateConfig(config(method, url)));
  await backend.start();
  t.after(() => backend.close());
  const values = [];
  const fetch = backend.client.fetch.bind(backend.client);
  t.mock.method(backend.client, 'fetch', async (...args) => {
    const response = await fetch(...args);
    values.push(response.headers.get('x-catalog'));
    return response;
  });
  return { page: await backend.fetch(url, t.signal), values };
}

for (const [label, suffix] of [['ASCII', 'e'], ['single byte', '\xe9'], ['two bytes', '\xc3\xa9'], ['all high bytes', high]]) {
  test('S5.2 HEAD preserves Content-Type through record identity, journal and export / ' + label, async t => {
    const type = 'text/plain; name="caf' + suffix + '"';
    const { url, hits } = await site(t, () => ({ headers: ['Content-Type: ' + type, 'Content-Length: 41'], hold: true }));
    const data_dir = await mkdtemp(join(tmpdir(), 's52-head-wire-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [url] };
    const events = await Array.fromAsync(collect(request, { data_dir, source: config('HEAD', url) }));
    assert.deepEqual(hits, [['HEAD', '/item', '']]);
    const scope = hash(['fixture', 'HEAD', url]);
    assert.equal(events.find(e => e.type === 'page_result').data.request_id, scope);
    const row = events.find(e => e.type === 'record_committed').data;
    const payload = { type, info: { status: 200, content_type: type, content_length: '41', last_modified: null } };
    assert.deepEqual(row.payload, payload);
    assert.equal(row.source_record_id, type);
    assert.equal(row.record_key, hash([scope, 'id', type]));
    assert.equal(row.content_hash, hash(payload));
    const id = events[0].run_id;
    assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
    for (const format of ['json', 'jsonl']) {
      const report = await exportRun(id, { data_dir, format });
      const data = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
      assert.deepEqual(format === 'json' ? data : [data], [row]);
    }
  });
}

for (const method of ['GET', 'POST']) {
  for (const framing of ['length', 'chunked', 'close', 'gzip']) {
    test('S5.2 HTTP preserves field bytes and UTF-8 body / ' + method + ' ' + framing, async t => {
      const headers = ['Content-Type: application/json', 'X-Catalog: ' + high];
      let body = Buffer.from(text);
      if (framing === 'gzip') {
        headers.push('Content-Encoding: gzip');
        body = gzipSync(body);
      }
      if (framing === 'chunked') {
        headers.push('Transfer-Encoding: chunked');
        body = Buffer.concat([Buffer.from(body.length.toString(16) + '\r\n'), body, Buffer.from('\r\n0\r\n\r\n')]);
      } else if (framing !== 'close') headers.push('Content-Length: ' + body.length);
      const { url, hits } = await site(t, () => ({ headers, body }));
      const { page, values } = await fetchPage(t, method, url);
      assert.deepEqual(hits, [[method, '/item', method === 'POST' ? '{"q":"书"}' : '']]);
      assert.equal(page.text, text);
      assert.deepEqual(values, [high]);
    });
  }

  for (const status of [204, 304, 401, 429]) {
    test('S5.2 HTTP receives headers without waiting for a body / ' + method + ' ' + status, async t => {
      const headers = ['X-Catalog: caf\xe9', 'Retry-After: 17'];
      if (status === 401 || status === 429) headers.push('Content-Length: 41');
      const { url } = await site(t, () => ({ status, headers, hold: true }));
      const { page, values } = await fetchPage(t, method, url);
      assert.equal(page.status, status);
      assert.equal(page.text, '');
      assert.equal(page.retry_after, '17');
      assert.deepEqual(values, ['caf\xe9']);
    });
  }
}

for (const method of ['GET', 'HEAD']) {
  test('S5.2 HTTP follows the original Location before the body / ' + method, async t => {
    const { url, hits } = await site(t, req => req.url === '/item'
      ? { status: 302, headers: ['Location: /caf\xe9', 'Content-Length: 41'], hold: true }
      : { headers: ['Content-Type: application/json', 'Content-Length: 0'] });
    const { page } = await fetchPage(t, method, url);
    assert.deepEqual(hits, [[method, '/item', ''], [method, '/caf%C3%A9', '']]);
    assert.equal(page.url, new URL('/café', url).href);
  });
}
