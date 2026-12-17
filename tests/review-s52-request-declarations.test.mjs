import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sdk from '../dist/index.js';
import { source } from './fixture.mjs';

const invalid = { code: 'CONFIG_INVALID' };
const hits = [];
let endpoint, request;
const site = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  hits.push([req.method, req.url, body]);
  if (req.url === '/pause' && hits.length === 1) return res.writeHead(429, { 'retry-after': '0' }).end();
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":200}');
});
before(async () => {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  endpoint = 'http://127.0.0.1:' + site.address().port + '/lookup';
  request = { schema_version: '4', source_id: 'fixture', seed_urls: [endpoint] };
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  site.closeAllConnections();
  await new Promise(resolve => site.close(resolve));
});

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'request-declarations-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function post(url = endpoint) {
  return { method: 'POST', read_only: true, idempotent: true, endpoint: url, json: { z: 1, a: false } };
}
function config(http_request) {
  return source({ http_request, respect_robots_txt: false,
    extraction: { adapter: 'json', fields: { ok: ['status'] }, required_fields: ['ok'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
}
function change(spec, key, kind, read) {
  const value = spec[key];
  if (kind === 'inherited') {
    delete spec[key];
    Object.setPrototypeOf(spec, { [key]: value });
  } else if (kind === 'hidden') Object.defineProperty(spec, key, { enumerable: false });
  else Object.defineProperty(spec, key, { enumerable: true, get() {
    read();
    if (kind === 'throwing getter') throw new Error('Unexpected request field read');
    return value;
  } });
  return spec;
}

for (const method of ['GET', 'HEAD', 'POST']) {
  const keys = method === 'POST' ? ['method', 'endpoint', 'read_only', 'idempotent'] : ['method'];
  for (const key of keys) for (const kind of ['inherited', 'hidden', 'getter', 'throwing getter']) {
    test('S5.2 declaration rejects ' + method + ' ' + kind + ' ' + key, () => {
      let reads = 0;
      const raw = config(change(method === 'POST' ? post() : { method }, key, kind, () => { reads++; }));
      if (kind === 'inherited' || kind === 'hidden') {
        const serialized = JSON.parse(JSON.stringify(raw));
        assert.equal(Object.hasOwn(serialized.http_request, key), false);
        assert.throws(() => sdk.validateConfig(serialized), invalid);
      }
      assert.throws(() => sdk.validateConfig(raw), invalid);
      assert.equal(reads, 0);
    });
  }
}

for (const [kind, key] of [['inherited', 'read_only'], ['hidden', 'idempotent']]) {
  test('S5.2 declaration rejects ' + kind + ' ' + key + ' before single or batch dispatch', async t => {
    const data_dir = await directory(t);
    const raw = config(change(post(), key, kind));
    await assert.rejects(Array.fromAsync(sdk.collect(request, { data_dir, source: raw })), invalid);
    const first = { source: { ...config(post()), source_id: 'first' }, request: { ...request, source_id: 'first' } };
    await assert.rejects(Array.fromAsync(sdk.collectMany([first, { source: raw, request }], { data_dir })), invalid);
    assert.deepEqual(hits, []);
    assert.deepEqual(await readdir(data_dir), []);
  });

  test('S5.2 declaration rejects ' + kind + ' ' + key + ' on explicit resume', async t => {
    const data_dir = await directory(t);
    const url = new URL('/pause', endpoint).href;
    const events = await Array.fromAsync(sdk.collect({ ...request, seed_urls: [url] }, { data_dir, source: config(post(url)) }));
    assert.equal(events.at(-1).type, 'run_paused');
    const id = events[0].run_id;
    const raw = config(change(post(url), key, kind));
    await assert.rejects(Array.fromAsync(sdk.resume(id, { data_dir, source: raw })), invalid);
    assert.equal(hits.length, 1);
    assert.deepEqual(await sdk.readRun(id, { data_dir }), events.at(-1).data);
    const restored = await Array.fromAsync(sdk.resume(id, { data_dir, source: config(post(url)) }));
    assert.equal(restored.at(-1).data.status, 'success');
    assert.deepEqual(hits, Array(2).fill(['POST', '/pause', '{"a":false,"z":1}']));
  });
}

for (const kind of ['plain', 'frozen', 'null prototype']) {
  test('S5.2 declaration accepts ' + kind + ' data properties and canonical POST bytes', async t => {
    const spec = post();
    if (kind === 'frozen') { Object.freeze(spec.json); Object.freeze(spec); }
    if (kind === 'null prototype') { Object.setPrototypeOf(spec.json, null); Object.setPrototypeOf(spec, null); }
    const data_dir = await directory(t);
    const events = await Array.fromAsync(sdk.collect(request, { data_dir, source: config(spec) }));
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.request_id, sdk.hash(['fixture', 'POST', endpoint, sdk.hash(spec.json)]));
    assert.equal(events.at(-1).data.status, 'success');
    assert.deepEqual(hits, [['POST', '/lookup', '{"a":false,"z":1}']]);
  });
}

test('S5.2 declaration accepts implicit GET and explicit GET and HEAD', () => {
  assert.equal(sdk.validateConfig(config(undefined)).http_request, undefined);
  for (const method of ['GET', 'HEAD']) {
    const spec = Object.freeze({ method });
    assert.deepEqual(sdk.validateConfig(config(spec)).http_request, spec);
  }
});
