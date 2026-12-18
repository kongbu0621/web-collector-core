import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { collectMany, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

const robots = '/robots.txt';
const policy = delay => 'User-agent: *\nCrawl-delay: ' + delay + '\n';

async function setup(t, { pauseAt, first = '1.1002', refresh = 200, next = '0' } = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 's54-delay-'));
  const pause = new AbortController(), hits = [], calls = [];
  let policies = 0;
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === robots) {
      const initial = ++policies === 1;
      res.writeHead(initial ? 200 : refresh, { 'content-type': 'text/plain' }).end(policy(initial ? first : next));
    } else if (pauseAt === 'headers' && !pause.signal.aborted) pause.abort();
    else res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>OK</h1>');
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { start, pace } = ImpitBackend.prototype;
  t.mock.method(ImpitBackend.prototype, 'start', async function () {
    await start.call(this);
    const fetch = this.client.fetch.bind(this.client);
    this.client.fetch = (url, options) => {
      calls.push({ path: new URL(url).pathname, at: Date.now() });
      return fetch(url, options);
    };
  });
  t.mock.method(ImpitBackend.prototype, 'pace', function (url, ...args) {
    const pending = pace.call(this, url, ...args);
    if (pauseAt === 'policy' && url.pathname === '/one') pause.abort();
    return pending;
  });
  const job = {
    source: source({ limits: { min_interval_ms: 0, run_timeout_ms: 20000, http_timeout_ms: 5000 } }),
    request: { schema_version: '4', source_id: 'fixture', seed_urls: [origin + '/one', origin + '/two'] },
  };
  const options = { data_dir, signal: t.signal };
  async function begin() {
    let end;
    if (pauseAt === 'startup') pause.abort();
    for await (const { event } of collectMany([job], { ...options, pause_signal: pause.signal })) {
      if (pauseAt === 'page' && event.type === 'page_result') pause.abort();
      end = event.data;
    }
    assert.equal(end.stop_reason, 'caller_paused');
    assert.equal(end.counts.network_requests, calls.length);
    assert.deepEqual(await readRun(end.run_id, options), end);
    return end.run_id;
  }
  function journal(id, edit) {
    const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'));
    try {
      edit?.(db, 'crawl_delay:' + origin);
      const read = key => JSON.parse(db.prepare('SELECT value FROM meta WHERE key=?').get(key + ':' + origin)?.value ?? '0');
      return { stamp: read('pace'), delay: read('crawl_delay') };
    } finally { db.close(); }
  }
  async function restart(id, pause_signal) {
    const result = (await Array.fromAsync(resume(id, { ...options, pause_signal }))).at(-1).data;
    assert.deepEqual(await readRun(id, options), result);
    assert.equal(result.counts.network_requests, calls.length);
    assert.deepEqual(calls.map(c => c.path), hits);
    return result;
  }
  return { begin, restart, journal, hits, calls, origin };
}

for (const [pauseAt, refresh, next, expected] of [
  ['policy', 404, '8', 0], ['headers', 200, '0', 0], ['page', 200, '0.0255', 26],
]) {
  test('S5.4 resume honors Crawl-delay before refreshing robots after pause at ' + pauseAt, { timeout: 30000 }, async t => {
    const { begin, restart, journal, calls, hits } = await setup(t, { pauseAt, refresh, next });
    const id = await begin(), saved = journal(id), before = calls.length;
    assert.deepEqual(hits, pauseAt === 'policy' ? [robots] : [robots, '/one']);
    const result = await restart(id);
    assert.equal(result.status, 'success');
    assert.equal(result.counts.records, 2);
    assert.deepEqual(hits.slice(before), pauseAt === 'page' ? [robots, '/two'] : [robots, '/one', '/two']);
    const gap = calls[before].at - saved.stamp;
    assert.ok(gap >= 1101, 'robots refresh after only ' + gap + ' ms');
    assert.equal(saved.delay, 1101);
    assert.equal(journal(id).delay, expected);
    assert.ok(calls[before + 1].at - calls[before].at >= expected);
  });
}

test('S5.4 a second pause interrupts a long saved delay without another dispatch', { timeout: 10000 }, async t => {
  const { begin, restart, journal, hits } = await setup(t, { pauseAt: 'policy', first: '1e310' });
  const id = await begin(), saved = journal(id);
  const stop = new AbortController(), { pace } = ImpitBackend.prototype;
  t.mock.method(ImpitBackend.prototype, 'pace', function (...args) {
    const pending = pace.apply(this, args);
    setTimeout(() => stop.abort(), 100);
    return pending;
  });
  assert.equal((await restart(id, stop.signal)).stop_reason, 'caller_paused');
  assert.deepEqual(hits, [robots]);
  assert.equal(saved.delay, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(journal(id), saved);
});

test('S5.4 a failed policy refresh preserves the old interval', async t => {
  const { begin, restart, journal, hits } = await setup(t, { pauseAt: 'policy', first: '0.1', refresh: 429 });
  const id = await begin();
  assert.equal((await restart(id)).stop_reason, 'rate_limited');
  assert.deepEqual(hits, [robots, robots]);
  assert.equal(journal(id).delay, 100);
});

test('S5.4 invalid saved delay stops dispatch, absent and other-origin values allow recovery', async t => {
  const { begin, restart, journal, hits } = await setup(t, { pauseAt: 'startup', first: '0' });
  const id = await begin();
  journal(id, (db, key) => db.prepare('INSERT INTO meta VALUES (?,?)').run(key, '"0"'));
  await assert.rejects(restart(id), { code: 'STORAGE_ERROR' });
  assert.deepEqual(hits, []);
  journal(id, (db, key) => db.prepare('UPDATE meta SET key=?, value=? WHERE key=?').run('crawl_delay:http://127.0.0.1', 'null', key));
  assert.equal((await restart(id)).status, 'success');
  assert.deepEqual(hits, [robots, '/one', '/two']);
});

test('S5.4 a failed delay commit prevents the first target request', async t => {
  const { begin, hits, origin } = await setup(t);
  const { run } = StatementSync.prototype;
  t.mock.method(StatementSync.prototype, 'run', function (...args) {
    if (args[0] === 'crawl_delay:' + origin) throw new Error('write failed');
    return run.apply(this, args);
  });
  await assert.rejects(begin(), { code: 'STORAGE_ERROR' });
  assert.deepEqual(hits, [robots]);
});
