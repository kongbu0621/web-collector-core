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

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
let base;
const server = createServer((req, res) => {
  req.resume();
  hits.push(req.method + ' ' + req.url);
  if (req.url === '/robots.txt' || req.url === '/loop') return res.writeHead(302, { location: req.url }).end();
  if (req.url === '/decode') return res.writeHead(200, { 'content-type': 'application/json;charset=unknown' }).end('{}');
  if (req.url === '/missing') return res.writeHead(302).end();
  const status = req.url.slice(1).split('-')[hits.length - 1] ?? '200';
  res.writeHead(Number(status), { 'retry-after': '0', 'content-type': 'application/json' }).end('{"status":200}');
});
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function setup(t, method, path, limits = {}, robots = false) {
  const data_dir = await mkdtemp(join(tmpdir(), 's52-attempts-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const endpoint = base + path;
  const config = source({
    respect_robots_txt: robots,
    http_request: method === 'POST' ? { method, endpoint, json: { n: 1 }, read_only: true, idempotent: true } : { method },
    extraction: { adapter: 'json', fields: { code: ['status'] }, required_fields: ['code'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000, max_redirects: 2,
      retry_transient_errors: true, retry_base_ms: 1, ...limits }
  });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [endpoint] };
  return { data_dir, request, config, run: () => collect(request, { source: config, data_dir }) };
}

// Keep every copy of the current counter in sync. For an earlier pause,
// change only its checkpoint, leaving the final snapshot untouched.
async function checkCount(data_dir, last, count, target = last) {
  const id = last.run_id, opts = { data_dir }, output = { data_dir, format: 'json' };
  assert.equal(last.data.counts.network_requests, hits.length);
  assert.deepEqual(await readRun(id, opts), last.data);
  assert.equal((await exportRun(id, output)).records, last.data.counts.records);
  const file = join(data_dir, 'runs', id, 'run.sqlite');
  const db = new DatabaseSync(file);
  try {
    const copy = structuredClone(target);
    copy.data.counts.network_requests = count;
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(copy), copy.seq).changes, 1);
    if (target === last) {
      db.prepare("UPDATE meta SET value=? WHERE key='network_requests'").run(String(count));
      db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(copy.data));
    }
  } finally { db.close(); }
  const snapshot = await readFile(file), sent = hits.length;
  if (target === last) await assert.rejects(readRun(id, opts), storage);
  else assert.deepEqual(await readRun(id, opts), last.data);
  await assert.rejects(exportRun(id, output), storage);
  if (last.data.resumable) await assert.rejects(resume(id, opts).next(), storage);
  else {
    const entry = (await planCleanup({ data_dir, retain_days: 0 })).entries.find(e => e.run_id === id);
    assert.equal(entry.decision, 'protected');
    assert.equal(entry.reason, 'invalid_journal');
  }
  assert.deepEqual(await readFile(file), snapshot);
  assert.equal(hits.length, sent);
}

for (const method of ['GET', 'HEAD', 'POST']) {
  for (const path of ['/503-200', '/503-503-503', '/429', '/503-429']) {
    test('S5.2 HTTP counts each response before retry or pause / ' + method + ' ' + path, async t => {
      const { run, data_dir } = await setup(t, method, path);
      const events = await Array.fromAsync(run());
      const codes = path.slice(1).split('-').map(s => ({ 200: null, 429: 'RATE_LIMITED', 503: 'HTTP_ERROR' })[s]);
      assert.deepEqual(events.filter(e => e.type === 'attempt_result').map(e => e.data.error?.code ?? null), codes);
      assert.deepEqual(hits, Array(codes.length).fill(method + ' ' + path));
      assert.equal(events.at(-1).type, path.endsWith('429') ? 'run_paused' : 'run_finished');
      await checkCount(data_dir, events.at(-1), codes.length - 1);
    });
  }

  for (const count of [0, 2]) {
    test('S5.2 HTTP assigns a prior 429 and subsequent retries to separate intervals / ' + method + ' ' + count, async t => {
      const { run, data_dir } = await setup(t, method, '/429-503-200');
      const paused = (await Array.fromAsync(run())).at(-1);
      assert.equal(paused.type, 'run_paused');
      assert.equal(paused.data.counts.network_requests, 1);
      const last = (await Array.fromAsync(resume(paused.run_id, { data_dir }))).at(-1);
      assert.equal(last.data.status, 'success');
      assert.equal(hits.length, 3);
      await checkCount(data_dir, last, count, paused);
    });
  }
}

for (const [method, path, limit, code, requests, robots = false] of [
  ['GET', '/loop', 0, 'REDIRECT_LIMIT', 1],
  ['HEAD', '/loop', 2, 'REDIRECT_LIMIT', 3],
  ['GET', '/loop', 10, 'REDIRECT_LIMIT', 11],
  ['POST', '/200', 2, 'REDIRECT_LIMIT', 3, true],
  ['POST', '/loop', 2, 'POLICY_DENIED', 1],
  ['HEAD', '/missing', 2, 'CONTENT_INVALID', 1],
  ['GET', '/decode', 2, 'PARSE_ERROR', 1]
]) {
  test('S5.2 HTTP counts responses without a page status / ' + method + ' ' + path + ' ' + limit, async t => {
    const { run, data_dir } = await setup(t, method, path, { max_redirects: limit }, robots);
    const events = await Array.fromAsync(run());
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.error.code, code);
    assert.equal(page.http_status, null);
    assert.deepEqual(hits, Array(requests).fill(robots ? 'GET /robots.txt' : method + ' ' + path));
    await checkCount(data_dir, events.at(-1), requests - 1);
  });
}

for (const [method, path] of [['GET', '/503-200'], ['HEAD', '/loop'], ['POST', '/429'], ['POST', '/200']]) {
  test('S5.2 HTTP rolls back the attempt result before delivery / ' + method + ' ' + path, async t => {
    const { run, data_dir } = await setup(t, method, path);
    const increment = RunStore.prototype.networkRequest;
    const hook = t.mock.method(RunStore.prototype, 'networkRequest', function () {
      if (hits.length) increment.call(this);
    });
    const events = [];
    await assert.rejects(async () => { for await (const e of run()) events.push(e); }, storage);
    hook.mock.restore();
    assert.deepEqual(events.map(e => e.type), ['run_started', 'attempt_started']);
    const id = events[0].run_id;
    const state = await readRun(id, { data_dir });
    assert.equal(state.counts.network_requests, path === '/loop' ? 2 : 0);
    assert.equal(state.counts.pending_pages, 1);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest.at(-1).data.counts.attempts, 2);
    assert.equal(rest.at(-1).data.counts.network_requests, hits.length - 1);
  });
}

for (const [code, stage] of [['TIMEOUT', 'http'], ['RATE_LIMITED', 'batch'], ['POLICY_DENIED', 'robots']]) {
  test('S5.2 HTTP permits a pre-dispatch ' + stage + ' failure with zero requests', async t => {
    const { run, data_dir } = await setup(t, 'HEAD', '/200', { retry_transient_errors: false });
    t.mock.method(ImpitBackend.prototype, 'fetch', async () => {
      throw new CollectorError(code, stage, 'Stopped before dispatch.', code !== 'POLICY_DENIED', null);
    });
    const events = await Array.fromAsync(run());
    const last = events.at(-1);
    assert.equal(events.find(e => e.type === 'attempt_result').data.error.code, code);
    assert.equal(last.data.counts.network_requests, 0);
    assert.deepEqual(hits, []);
    assert.deepEqual(await readRun(last.run_id, { data_dir }), last.data);
    assert.equal((await exportRun(last.run_id, { data_dir, format: 'json' })).records, 0);
  });
}

async function interruptAfter503(t, run) {
  const { appendEvent } = RunStore.prototype;
  const cut = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    const accepted = await appendEvent.call(this, event, ...args);
    if (event.type === 'attempt_result') throw new Error('Interrupted after the 503');
    return accepted;
  });
  let id;
  await assert.rejects(async () => { for await (const event of run()) id = event.run_id; }, storage);
  cut.mock.restore();
  return id;
}

// Keep the current job and the event identical. After a successful retry
// only the history still contains the failed attempt.
function changeDeadline(file, value, current) {
  const db = new DatabaseSync(file);
  try {
    const event = JSON.parse(db.prepare("SELECT json FROM events WHERE json_extract(json,'$.type')='attempt_result' ORDER BY seq LIMIT 1").get().json);
    assert.equal(event.data.error.retryable, true);
    assert.ok(Date.parse(event.data.not_before) > 0);
    event.data.not_before = value;
    const text = JSON.stringify(event);
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(text, event.seq).changes, 1);
    if (current) assert.equal(db.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(text, event.data.request_id).changes, 1);
  } finally { db.close(); }
}

for (const method of ['GET', 'HEAD', 'POST']) {
  for (const value of [null, new Date(0).toISOString(), new Date(-1).toISOString()]) {
    test('S5.2 HTTP retry deadline must survive interruption / ' + method + ' ' + value, async t => {
      const { data_dir, run } = await setup(t, method, '/503-200', { retry_base_ms: 60000 });
      const id = await interruptAfter503(t, run);
      const file = join(data_dir, 'runs', id, 'run.sqlite');
      assert.equal((await readRun(id, { data_dir })).not_before, null);
      changeDeadline(file, value, true);
      const snapshot = await readFile(file);
      await assert.rejects(readRun(id, { data_dir }), storage);
      await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
      await assert.rejects(resume(id, { data_dir }).next(), storage);
      assert.deepEqual(await readFile(file), snapshot);
      assert.deepEqual(hits, [method + ' /503-200']);
    });
  }

  test('S5.2 HTTP retry deadline checked before committing a failure / ' + method, async t => {
    const { data_dir, run } = await setup(t, method, '/503-200');
    const { appendEvent } = RunStore.prototype;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if (event.type === 'attempt_result' && event.data.error) event.data.not_before = null;
      return appendEvent.call(this, event, ...args);
    });
    const events = [];
    await assert.rejects(async () => { for await (const event of run()) events.push(event); }, storage);
    assert.deepEqual(events.map(e => e.type), ['run_started', 'attempt_started']);
    assert.deepEqual(hits, [method + ' /503-200']);
    const id = events[0].run_id;
    assert.equal((await readRun(id, { data_dir })).seq, events.at(-1).seq);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
  });

  for (const restart of [false, true]) {
    test('S5.2 HTTP retry deadline checked in earlier results / ' + method + ' restart=' + restart, async t => {
      const { data_dir, run } = await setup(t, method, '/503-200');
      const stream = restart ? resume(await interruptAfter503(t, run), { data_dir }) : run();
      const last = (await Array.fromAsync(stream)).at(-1);
      const id = last.run_id, file = join(data_dir, 'runs', id, 'run.sqlite');
      assert.equal(last.data.status, 'success');
      assert.deepEqual(await readRun(id, { data_dir }), last.data);
      changeDeadline(file, null, false);
      const snapshot = await readFile(file);
      // A short read stops at run_resumed. Replay checks both invocations.
      if (restart) assert.deepEqual(await readRun(id, { data_dir }), last.data);
      else await assert.rejects(readRun(id, { data_dir }), storage);
      await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
      const entry = (await planCleanup({ data_dir, retain_days: 0 })).entries.find(e => e.run_id === id);
      assert.equal(entry.decision, 'protected');
      assert.equal(entry.reason, 'invalid_journal');
      assert.deepEqual(await readFile(file), snapshot);
      assert.deepEqual(hits, Array(2).fill(method + ' /503-200'));
    });
  }
}

for (const code of ['TIMEOUT', 'NETWORK_ERROR']) {
  test('S5.2 HTTP retry deadline required even on the final failure / ' + code, async t => {
    const { data_dir, run } = await setup(t, 'HEAD', '/200', { max_attempts_per_request: 1 });
    t.mock.method(ImpitBackend.prototype, 'fetch', async () => {
      throw new CollectorError(code, 'http', 'No response.', true);
    });
    const events = await Array.fromAsync(run());
    const id = events[0].run_id;
    assert.equal(events.find(e => e.type === 'attempt_result').data.error.code, code);
    assert.equal(events.find(e => e.type === 'page_result').data.error.code, 'BUDGET_EXCEEDED');
    assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
    changeDeadline(join(data_dir, 'runs', id, 'run.sqlite'), null, true);
    await assert.rejects(readRun(id, { data_dir }), storage);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
    assert.deepEqual(hits, []);
  });
}

for (const [status, enabled] of [[503, false], [404, true]]) {
  test('S5.2 HTTP retry deadline unnecessary without retry eligibility / ' + status, async t => {
    const { data_dir, run } = await setup(t, 'POST', '/' + status, { retry_transient_errors: enabled });
    const events = await Array.fromAsync(run());
    const last = events.at(-1);
    assert.equal(events.find(e => e.type === 'attempt_result').data.not_before, null);
    assert.deepEqual(hits, ['POST /' + status]);
    assert.deepEqual(await readRun(last.run_id, { data_dir }), last.data);
    assert.equal((await exportRun(last.run_id, { data_dir, format: 'json' })).records, 0);
  });
}

test('S5.2 HTTP retry deadline may already have elapsed on resume', async t => {
  const { data_dir, run } = await setup(t, 'HEAD', '/503-200');
  const id = await interruptAfter503(t, run);
  changeDeadline(join(data_dir, 'runs', id, 'run.sqlite'), new Date(1).toISOString(), true);
  assert.equal((await readRun(id, { data_dir })).not_before, null);
  const last = (await Array.fromAsync(resume(id, { data_dir }))).at(-1);
  assert.equal(last.data.status, 'success');
  assert.deepEqual(hits, ['HEAD /503-200', 'HEAD /503-200']);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
});

test('S5.2 HTTP resume can complete another pending page before returning to an interrupted retry', async t => {
  const { data_dir, request, run } = await setup(t, 'GET', '/503-200');
  request.seed_urls.push(base + '/200');
  const { pending } = RunStore.prototype;
  const id = await interruptAfter503(t, run);
  t.mock.method(RunStore.prototype, 'pending', function (limit) { return pending.call(this, limit).reverse(); });
  const last = (await Array.fromAsync(resume(id, { data_dir }))).at(-1);
  assert.deepEqual(hits, ['GET /503-200', 'GET /200', 'GET /503-200']);
  assert.equal(last.data.status, 'success');
  assert.equal(last.data.counts.network_requests, 3);
  assert.deepEqual(await readRun(id, { data_dir }), last.data);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
});

test('S5.2 HTTP accepts a retry after a timeout before dispatch, without charging the timeout', async t => {
  const { data_dir, run } = await setup(t, 'HEAD', '/200');
  t.mock.method(ImpitBackend.prototype, 'fetch', async () => {
    throw new CollectorError('TIMEOUT', 'http', 'Stopped before dispatch.', true);
  }, { times: 1 });
  const last = (await Array.fromAsync(run())).at(-1);
  assert.equal(last.data.status, 'success');
  assert.equal(last.data.counts.attempts, 2);
  assert.equal(last.data.counts.network_requests, 1);
  assert.deepEqual(hits, ['HEAD /200']);
  assert.deepEqual(await readRun(last.run_id, { data_dir }), last.data);
  assert.equal((await exportRun(last.run_id, { data_dir, format: 'json' })).records, 1);
});

for (const [method, path, failure] of [
  ['HEAD', '/200', null], ['HEAD', '/404', 'HTTP_ERROR'], ['GET', '/200', 'CONTENT_INVALID']
]) {
  test('S5.2 HTTP retains the response count when interrupted before page commit / ' + method + ' ' + path, async t => {
    const { run, data_dir, config } = await setup(t, method, path);
    // A numeric value can be extracted, but cannot be the next page URL.
    if (method === 'GET') config.discovery = { json_next_path: ['status'] };
    const cut = t.mock.method(RunStore.prototype, 'commitPage', async () => { throw new Error('Cut before P1'); });
    const events = [];
    await assert.rejects(async () => { for await (const event of run()) events.push(event); }, storage);
    cut.mock.restore();
    assert.equal(events.at(-1).type, 'attempt_result');
    assert.equal(events.at(-1).data.error?.code ?? null, failure);
    if (method === 'GET') assert.equal(events.at(-1).data.error.stage, 'discovery');
    const id = events[0].run_id, opts = { data_dir };
    const file = join(data_dir, 'runs', id, 'run.sqlite');
    const setCount = n => {
      const db = new DatabaseSync(file);
      try { db.prepare("UPDATE meta SET value=? WHERE key='network_requests'").run(String(n)); }
      finally { db.close(); }
    };
    assert.equal((await readRun(id, opts)).counts.network_requests, 1);
    setCount(0);
    await assert.rejects(readRun(id, opts), storage);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
    await assert.rejects(resume(id, opts).next(), storage);
    assert.equal(hits.length, 1);
    setCount(1);
    const last = (await Array.fromAsync(resume(id, opts))).at(-1);
    // A valid response still needs extraction. A permanent rejection can
    // be settled from its durable attempt without sending it again.
    assert.equal(hits.length, failure ? 1 : 2);
    assert.equal(last.data.counts.network_requests, hits.length);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, failure ? 0 : 1);
  });
}
