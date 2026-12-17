import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const hits = [], sites = [], bases = [];
const storage = { code: 'STORAGE_ERROR' };
let policy, root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 's52-robots-counts-'));
  for (const i of [0, 1]) {
    const site = createServer((req, res) => {
      req.resume();
      hits.push([i, req.method, req.url]);
      if (req.url === '/robots.txt') {
        if (policy === 'deny') return res.end('User-agent: *\nDisallow: /\n');
        if (policy === 'rate') return res.writeHead(429, { 'retry-after': '0' }).end();
        if (policy === 'redirect' && !i) return res.writeHead(302, { location: bases[1] + '/rules' }).end();
        return res.writeHead(404).end();
      }
      if (req.url === '/rules') return res.end('User-agent: *\nAllow: /\n');
      if (req.url === '/same') return res.writeHead(302, { location: '/ok' }).end();
      if (req.url === '/cross') return res.writeHead(307, { location: bases[1] + '/ok' }).end();
      if (req.url === '/retry' && hits.filter(h => h[2] === '/retry').length === 1)
        return res.writeHead(503).end();
      res.writeHead(req.url === '/fail' ? 404 : 200, { 'content-type': 'application/json' }).end('{"status":200}');
    });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    sites.push(site);
    bases.push('http://127.0.0.1:' + site.address().port);
  }
});
beforeEach(() => { hits.length = 0; policy = 'missing'; });
after(async () => {
  for (const site of sites) {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
  }
  await rm(root, { recursive: true, force: true });
});

async function setup(method, paths) {
  const data_dir = await mkdtemp(join(root, 'run-'));
  const seeds = paths.map(p => bases[0] + p);
  const config = source({
    http_request: method === 'POST'
      ? { method, endpoint: seeds[0], json: { page: 1 }, read_only: true, idempotent: true }
      : { method },
    extraction: { adapter: 'json', fields: { code: ['status'] }, required_fields: ['code'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000, retry_transient_errors: true, retry_base_ms: 1 }
  });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: seeds };
  return { data_dir, config, run: pause_signal => collect(request, { source: config, data_dir, pause_signal }) };
}

async function check(data_dir, last) {
  assert.equal(last.data.counts.network_requests, hits.length);
  assert.deepEqual(await readRun(last.run_id, { data_dir }), last.data);
  assert.equal((await exportRun(last.run_id, { data_dir, format: 'json' })).records, last.data.counts.records);
}

// Change all three copies for a final snapshot or just the earlier pause.
// The remaining counter still covers all target responses and redirect hops.
async function undercount(data_dir, last, target = last, shortRead = true) {
  await check(data_dir, last);
  const id = last.run_id, file = join(data_dir, 'runs', id, 'run.sqlite');
  const copy = structuredClone(target);
  copy.data.counts.network_requests--;
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(copy), copy.seq).changes, 1);
    if (target === last) {
      db.prepare("UPDATE meta SET value=? WHERE key='network_requests'").run(String(copy.data.counts.network_requests));
      db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(copy.data));
    }
  } finally { db.close(); }
  const snapshot = await readFile(file), sent = hits.length;
  if (shortRead) await assert.rejects(readRun(id, { data_dir }), storage);
  else assert.deepEqual(await readRun(id, { data_dir }), target === last ? copy.data : last.data);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
  if (last.data.resumable) await assert.rejects(resume(id, { data_dir }).next(), storage);
  else {
    const plan = await planCleanup({ data_dir, retain_days: 0 });
    const entry = plan.entries.find(e => e.run_id === id);
    assert.equal(entry.decision, 'protected');
    assert.equal(entry.reason, 'invalid_journal');
  }
  assert.equal(hits.length, sent);
  assert.deepEqual(await readFile(file), snapshot);
}

for (const method of ['GET', 'HEAD', 'POST']) {
  for (const path of ['/ok', '/fail', '/retry']) {
    test('S5.2 robots and target use separate requests / ' + method + ' ' + path, async () => {
      const { run, data_dir } = await setup(method, [path]);
      const last = (await Array.fromAsync(run())).at(-1);
      assert.equal(last.data.status, path === '/fail' ? 'failed' : 'success');
      assert.deepEqual(hits, [[0, 'GET', '/robots.txt'], ...Array(path === '/retry' ? 2 : 1).fill([0, method, path])]);
      await undercount(data_dir, last);
    });
  }

  test('S5.2 robots request cannot pay for a valid attempt before delivery / ' + method, async t => {
    const { run, data_dir } = await setup(method, ['/ok']);
    const original = RunStore.prototype.networkRequest;
    const hook = t.mock.method(RunStore.prototype, 'networkRequest', function () {
      if (!hits.length) original.call(this);
    });
    const events = [];
    await assert.rejects(async () => { for await (const e of run()) events.push(e); }, storage);
    hook.mock.restore();
    assert.deepEqual(events.map(e => e.type), ['run_started', 'attempt_started']);
    assert.deepEqual(hits, [[0, 'GET', '/robots.txt'], [0, method, '/ok']]);
    const id = events[0].run_id;
    assert.equal((await readRun(id, { data_dir })).counts.network_requests, 1);
    const last = (await Array.fromAsync(resume(id, { data_dir }))).at(-1);
    assert.equal(last.data.status, 'success');
    assert.equal(last.data.counts.network_requests, 3);
  });

  test('S5.2 robots 429 can pause before dispatch / ' + method, async () => {
    policy = 'rate';
    const { run, data_dir } = await setup(method, ['/ok']);
    const paused = (await Array.fromAsync(run())).at(-1);
    assert.equal(paused.type, 'run_paused');
    assert.deepEqual(hits, [[0, 'GET', '/robots.txt']]);
    await check(data_dir, paused);
    policy = 'missing';
    const last = (await Array.fromAsync(resume(paused.run_id, { data_dir }))).at(-1);
    assert.equal(last.data.status, 'success');
    assert.equal(hits.length, 3);
    await check(data_dir, last);
  });
}

for (const method of ['GET', 'HEAD']) {
  for (const path of ['/same', '/cross']) {
    test('S5.2 robots count follows the redirect origin / ' + method + ' ' + path, async () => {
      const { run, data_dir } = await setup(method, [path, '/after']);
      const last = (await Array.fromAsync(run())).at(-1);
      assert.equal(last.data.counts.succeeded_pages, 2);
      const cross = path === '/cross';
      assert.deepEqual(hits, [[0, 'GET', '/robots.txt'], [0, method, path],
        ...(cross ? [[1, 'GET', '/robots.txt']] : []), [Number(cross), method, '/ok'], [0, method, '/after']]);
      await undercount(data_dir, last);
    });
  }

  for (const first of [true, false]) {
    test('S5.2 robots cache restarts on resume / ' + method + ' first=' + first, async () => {
      const { run, data_dir } = await setup(method, ['/ok', '/after']);
      const stop = new AbortController();
      let paused;
      for await (const e of run(stop.signal)) {
        if (e.type === 'page_result') stop.abort();
        paused = e;
      }
      assert.equal(paused.type, 'run_paused');
      await check(data_dir, paused);
      const last = (await Array.fromAsync(resume(paused.run_id, { data_dir }))).at(-1);
      assert.deepEqual(hits, [[0, 'GET', '/robots.txt'], [0, method, '/ok'], [0, 'GET', '/robots.txt'], [0, method, '/after']]);
      // The summary has no cache history. Full replay must separate both invocations.
      await undercount(data_dir, last, first ? paused : last, false);
    });
  }

  test('S5.2 a cached robots denial is shared by same-origin targets / ' + method, async () => {
    policy = 'deny';
    const { run, data_dir } = await setup(method, ['/ok', '/after']);
    const last = (await Array.fromAsync(run())).at(-1);
    assert.deepEqual(hits, [[0, 'GET', '/robots.txt']]);
    assert.equal(last.data.counts.failed_pages, 2);
    await undercount(data_dir, last);
  });
}

test('S5.2 a policy redirect is anonymous and does not authorize the other origin', async () => {
  policy = 'redirect';
  const { run, data_dir } = await setup('HEAD', ['/cross']);
  const last = (await Array.fromAsync(run())).at(-1);
  assert.deepEqual(hits, [[0, 'GET', '/robots.txt'], [1, 'GET', '/rules'], [0, 'HEAD', '/cross'],
    [1, 'GET', '/robots.txt'], [1, 'HEAD', '/ok']]);
  await check(data_dir, last);
});

test('S5.2 disabled robots has no policy charge', async () => {
  const { run, config, data_dir } = await setup('GET', ['/cross', '/after']);
  config.respect_robots_txt = false;
  const last = (await Array.fromAsync(run())).at(-1);
  assert.deepEqual(hits, [[0, 'GET', '/cross'], [1, 'GET', '/ok'], [0, 'GET', '/after']]);
  await check(data_dir, last);
});

test('S5.2 HTTP timeout after loading robots can retry with the same policy', async t => {
  const { run, data_dir } = await setup('POST', ['/ok']);
  t.mock.method(ImpitBackend.prototype, 'fetch', async function (input, signal) {
    await this.ensureRobots(new URL(input), signal);
    throw new CollectorError('TIMEOUT', 'http', 'Stopped before sending the target.', true);
  }, { times: 1 });
  const last = (await Array.fromAsync(run())).at(-1);
  assert.deepEqual(hits, [[0, 'GET', '/robots.txt'], [0, 'POST', '/ok']]);
  assert.equal(last.data.counts.attempts, 2);
  assert.equal(last.data.status, 'success');
  await undercount(data_dir, last);
});

for (const path of ['/ok', '/cross', '/fail']) {
  test('S5.2 delayed page delivery does not require another policy fetch / ' + path, async t => {
    const { run, data_dir } = await setup('HEAD', [path]);
    const { appendEvent } = RunStore.prototype;
    const hook = t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if (event.type === 'page_result') throw new Error('Interrupted before delivery');
      return appendEvent.call(this, event, ...args);
    });
    const events = [];
    await assert.rejects(async () => { for await (const e of run()) events.push(e); }, storage);
    hook.mock.restore();
    const id = events[0].run_id, sent = hits.length;
    assert.equal(sent, path === '/cross' ? 4 : 2);
    const last = (await Array.fromAsync(resume(id, { data_dir }))).at(-1);
    assert.equal(last.data.status, path === '/fail' ? 'failed' : 'success');
    assert.equal(hits.length, sent);
    await undercount(data_dir, last);
  });
}

test('S5.2 policy on a new port cannot be replaced by a same-origin redirect', async t => {
  const { run, data_dir } = await setup('HEAD', ['/cross']);
  const original = RunStore.prototype.networkRequest;
  const hook = t.mock.method(RunStore.prototype, 'networkRequest', function () {
    if (hits.length !== 2) original.call(this);
  });
  const events = [];
  await assert.rejects(async () => { for await (const e of run()) events.push(e); }, storage);
  hook.mock.restore();
  assert.equal(events.at(-1).type, 'attempt_result');
  const id = events[0].run_id;
  const state = await readRun(id, { data_dir });
  assert.equal(state.counts.records, 0);
  assert.equal(state.counts.pending_pages, 1);
  assert.equal(state.counts.network_requests, 3);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
  const last = (await Array.fromAsync(resume(id, { data_dir }))).at(-1);
  assert.equal(last.data.status, 'success');
  assert.equal(hits.length, 8);
  assert.equal(last.data.counts.network_requests, 7);
});

test('S5.2 paused run protects the policy charge before more work', async () => {
  const { run, data_dir } = await setup('GET', ['/ok', '/after']);
  const stop = new AbortController();
  let last;
  for await (const event of run(stop.signal)) {
    if (event.type === 'page_result') stop.abort();
    last = event;
  }
  assert.equal(last.type, 'run_paused');
  assert.equal(hits.length, 2);
  await undercount(data_dir, last);
});
