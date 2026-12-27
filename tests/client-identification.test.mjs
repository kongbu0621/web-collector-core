import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, validateConfig } from '../dist/index.js';
import * as resources from '../dist/backends/browser-resources.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { source } from './fixture.mjs';

const identity = 'web-collector-core/0.1 (+https://github.com/kongbu0621/web-collector-core)';
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'collector-identity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('collector identity requires an explicit boolean and preserves omitted configuration', () => {
  assert.ok(!Object.hasOwn(validateConfig(source()), 'identify_collector'));
  for (const value of [false, true])
    assert.equal(validateConfig(source({ identify_collector: value })).identify_collector, value);
  for (const value of [null, 0, 1, 'true', 'agent\r\nOther: 1', {}, []])
    assert.throws(() => validateConfig(source({ identify_collector: value })), { code: 'CONFIG_INVALID' });
  const hidden = source();
  let called = false;
  Object.defineProperty(hidden, 'identify_collector', { enumerable: true, get() { called = true; return true; } });
  assert.throws(() => validateConfig(hidden), { code: 'CONFIG_INVALID' });
  assert.equal(called, false);
  assert.throws(() => validateConfig(Object.assign(Object.create({ identify_collector: true }), source())), { code: 'CONFIG_INVALID' });
});

test('identified HTTP discloses the same project on robots and every redirect hop', async t => {
  const data_dir = await directory(t);
  const hits = [];
  const server = createServer((req, res) => {
    hits.push([req.url, req.headers['user-agent']]);
    if (req.url === '/robots.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nAllow: /');
    if (req.url === '/start') return res.writeHead(302, { location: '/finish' }).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>finished</h1>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port + '/start';
  for (const option of [{}, { identify_collector: true }, { identify_collector: false }]) {
    const config = source({ ...option, limits: { min_interval_ms: 0, http_timeout_ms: 5000 } });
    const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [url] },
      { source: config, data_dir }));
    assert.equal(events.at(-1).data.status, 'success');
    assert.deepEqual(hits.map(h => h[0]), ['/robots.txt', '/start', '/finish']);
    for (const [, agent] of hits) {
      if (option.identify_collector) assert.equal(agent, identity);
      else assert.ok(!agent?.includes('web-collector-core'));
    }
    hits.length = 0;
  }
});

test('session reuse binds the project identity without invalidating legacy sessions', async t => {
  const root = await directory(t);
  async function open(backend, key, option, save = false) {
    const store = new SessionStore();
    try {
      await store.open(root, validateConfig(source({ session_ref: key, ...option })), backend, '1');
      if (save) { store.state = { label: key }; await store.save(); }
      assert.deepEqual(store.state, { label: key });
    } finally { await store.close(); }
  }
  for (const backend of ['impit', 'chromium', 'camoufox']) {
    const off = { identify_collector: false }, on = { identify_collector: true };
    await open(backend, 'original', {}, true);
    await open(backend, 'original', off);
    await assert.rejects(open(backend, 'original', on), { code: 'RESUME_INCOMPATIBLE' });
    await open(backend, 'original', {});
    await open(backend, 'identified', on, true);
    await assert.rejects(open(backend, 'identified', off), { code: 'RESUME_INCOMPATIBLE' });
    await open(backend, 'identified', on);
  }
});

test('browser identification is offline, cancellable and releases failed contexts', async () => {
  assert.equal(typeof resources.identifiedUserAgent, 'function');
  for (const scenario of ['ok', 'cancel', 'unexpected-page', 'invalid', 'read-failed', 'close-failed']) {
    const controller = new AbortController();
    let reads = 0, closes = 0;
    const browser = { async newContext(options) {
      assert.deepEqual(options, { offline: true, serviceWorkers: 'block' });
      if (scenario === 'cancel') controller.abort();
      return {
        async newPage() { return {
          url: () => scenario === 'unexpected-page' ? 'https://invalid.example/' : 'about:blank',
          async evaluate() {
            reads++;
            if (scenario === 'read-failed') throw new Error('private detail');
            return scenario === 'invalid' ? 'agent\r\nOther: 1' : 'Browser/1.0';
          },
        }; },
        async close() { closes++; if (scenario === 'close-failed') throw new Error('private detail'); },
      };
    } };
    const result = resources.identifiedUserAgent(browser, controller.signal);
    if (scenario === 'ok') assert.equal(await result, 'Browser/1.0 ' + identity);
    else await assert.rejects(result, error => !error.message.includes('private detail') &&
      (scenario !== 'cancel' || error.code === 'CANCELLED'));
    assert.equal(closes, 1);
    assert.equal(reads, ['cancel', 'unexpected-page'].includes(scenario) ? 0 : 1);
  }
});
