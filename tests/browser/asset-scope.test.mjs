import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../../dist/index.js';
import { source } from '../fixture.mjs';

const browser_manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(browser_manifest);

async function site(t, host, serve) {
  const server = createServer(serve);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://' + host + ':' + server.address().port;
}

for (const mode of ['browser', 'stealth']) test(mode + ' only omits direct external assets with explicit opt-in', { timeout: 120000 }, async t => {
  const data_dir = await mkdtemp(join(tmpdir(), 'asset-scope-'));
  t.after(() => rm(data_dir, { force: true, recursive: true }));
  const denied = [];
  let images = 0;
  const external = await site(t, '127.0.0.2', (req, res) => {
    denied.push(req.url);
    res.end('unexpected');
  });
  const base = await site(t, '127.0.0.1', (req, res) => {
    if (req.url === '/image') { images++; return res.end(); }
    if (req.url === '/local.js') {
      res.setHeader('content-type', 'application/javascript');
      return res.end('document.querySelector("h1").textContent = "ready"');
    }
    if (req.url === '/go') {
      res.writeHead(302, { location: external + '/remote.js' });
      return res.end();
    }
    const assets = {
      '/image-test': '<img src="/image">',
      '/direct': '<script src="' + external + '/remote.js"></script><link rel="stylesheet" href="' + external + '/remote.css">',
      '/redirect': '<script src="/go"></script>',
      '/frame': '<iframe src="' + external + '/frame"></iframe>',
      '/fetch': '<script>window.apiDone = fetch("' + external + '/api").catch(() => {})</script>',
    };
    res.setHeader('content-type', 'text/html');
    // DOMContentLoaded can precede the iframe's first guard check. Wait
    // for eager assets and the separate fetch, which does not delay load.
    res.end('<h1>waiting</h1>' + (assets[req.url] ?? '') + '<script src="/local.js"></script>' +
      '<script>addEventListener("load", async () => {' +
      'await window.apiDone; document.querySelector("h1").id = "settled" })</script>');
  });
  async function visit(path, browser, max_browser_requests = 20) {
    const config = source({ mode, respect_robots_txt: false, browser: { ...browser, wait_selector: '#settled' },
      allowed_private_addresses: ['127.0.0.1', '127.0.0.2'],
      limits: { min_interval_ms: 0, run_timeout_ms: 24000, browser_timeout_ms: 18000, max_browser_requests } });
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [base + path] };
    const events = [];
    for await (const event of collect(request, { source: config, data_dir, browser_manifest })) events.push(event);
    assert.deepEqual(denied, []);
    return { record: events.find(e => e.type === 'record_committed')?.data.payload,
      error: events.find(e => e.type === 'page_result').data.error?.code };
  }
  const opt = { omit_assets: ['external'] };
  assert.equal((await visit('/image-test', { omit_assets: ['images', 'external'] })).record.title, 'ready');
  assert.equal(images, 0);
  assert.equal((await visit('/image-test', opt)).record.title, 'ready');
  assert.equal(images, 1);
  assert.equal((await visit('/direct', {})).error, 'POLICY_DENIED');
  assert.deepEqual(await visit('/direct', opt), { record: { title: 'ready' }, error: undefined });
  assert.equal((await visit('/direct', opt, 2)).error, 'BUDGET_EXCEEDED');
  for (const path of ['/redirect', '/frame', '/fetch']) {
    const result = await visit(path, opt);
    assert.equal(result.error, 'POLICY_DENIED', path);
    assert.equal(result.record, undefined, path);
  }
});
