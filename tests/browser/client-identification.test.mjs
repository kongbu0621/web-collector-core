import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../../dist/index.js';
import { source } from '../fixture.mjs';

const browser_manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(browser_manifest);
const identity = 'web-collector-core/0.1 (+https://github.com/kongbu0621/web-collector-core)';

for (const mode of ['browser', 'stealth']) test(mode + ' discloses the collector on robots, document and subresource only when requested', { timeout: 120000 }, async t => {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-user-agent-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, agent: req.headers['user-agent'] });
    if (req.url === '/robots.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nAllow: /');
    if (req.url === '/script.js') return res.writeHead(200, { 'content-type': 'application/javascript' })
      .end('document.querySelector("h1").textContent = navigator.userAgent');
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1></h1><script src="/script.js"></script>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  for (const identified of [false, true]) {
    const config = source({ mode, ...(identified ? { identify_collector: true } : {}),
      limits: { min_interval_ms: 0, max_attempts_per_request: 1, run_timeout_ms: 48000 } });
    const url = 'http://127.0.0.1:' + server.address().port + '/document';
    const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [url] },
      { source: config, data_dir, browser_manifest }));
    assert.equal(events.at(-1).data.status, 'success');
    const { title } = events.find(e => e.type === 'record_committed').data.payload;
    assert.match(title, mode === 'browser' ? /Chrome\// : /Firefox\//);
    assert.equal(title.endsWith(' ' + identity), identified);
    assert.equal(title.split(identity).length, identified ? 2 : 1);
    assert.deepEqual(hits.slice(0, 3).map(h => h.path), ['/robots.txt', '/document', '/script.js']);
    assert.equal(hits[0].agent === identity, identified);
    for (const hit of hits.slice(1)) assert.equal(hit.agent, title);
    hits.length = 0;
  }
});
