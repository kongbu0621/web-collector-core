import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, exportRun, pageSchema, planCleanup, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
let base, robotsStatus;
const server = createServer((req, res) => {
  hits.push(req.method + ' ' + req.url);
  req.resume();
  if (req.url === '/robots.txt') return res.writeHead(robotsStatus).end();
  const [code, format] = req.url.slice(1).split('/');
  if (format === 'malformed') return res.writeHead(200, { 'content-type': 'application/json' }).end('{');
  if (format === 'fragment') return res.writeHead(302, { location: '/item#section' }).end();
  if (code === '429') return res.writeHead(429, { 'retry-after': '0' }).end();
  if (format === 'decode')
    return res.writeHead(200, { 'content-type': 'application/json;charset=invalid-charset' }).end('{}');
  if (format === 'challenge')
    return res.writeHead(Number(code), { 'content-type': 'text/html' }).end('<title>Just a moment</title>');
  res.writeHead(Number(code), { 'content-type': 'application/json' }).end('{"value":1}');
});
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; robotsStatus = 404; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function setup(t, method, path, retry = false) {
  const data_dir = await mkdtemp(join(tmpdir(), 'http-failure-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const endpoint = base + '/' + path;
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [endpoint] };
  const config = source({ respect_robots_txt: false,
    http_request: method === 'POST' ? { method, endpoint, json: { n: 1 }, read_only: true, idempotent: true } : { method },
    extraction: { adapter: 'json', fields: { code: ['status'] }, required_fields: ['code'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000, max_attempts_per_request: path === '429' ? 1 : 2,
      retry_transient_errors: retry, retry_base_ms: 1 } });
  const options = { data_dir, source: config };
  const events = [];
  const drain = async () => { for await (const event of collect(request, options)) events.push(event); };
  return { events, drain, data_dir, options };
}

async function checkCorruption(events, data_dir, change) {
  const id = events[0].run_id;
  const event = events.find(e => e.type === 'page_result');
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
  const data = pageSchema.parse({ ...event.data, ...change });
  const file = join(data_dir, 'runs', id, 'run.sqlite');
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(data), data.request_id).changes, 1);
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify({ ...event, data }), event.seq).changes, 1);
  } finally { db.close(); }
  const before = await readFile(file);
  await assert.rejects(readRun(id, { data_dir }), storage);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
  await assert.rejects(resume(id, { data_dir }).next(), storage);
  const entry = (await planCleanup({ data_dir, retain_days: 0 })).entries.find(e => e.run_id === id);
  assert.equal(entry.decision, 'protected');
  assert.equal(entry.reason, 'invalid_journal');
  assert.deepEqual(await readFile(file), before);
}

// Both stored page copies agree. The last attempt independently records the
// rejection and its retryability even when a limit supersedes the page error.
for (const [method, original, change, retry = false] of [
  ['HEAD', 404, { http_status: 200 }],
  ['HEAD', 403, { http_status: 401 }],
  ['HEAD', 403, { http_status: 200 }],
  ['POST', '403/challenge', { http_status: 401 }],
  ['POST', 401, { http_status: 403 }],
  ['POST', 503, { http_status: 404 }],
  ['POST', 503, { http_status: 404 }, true],
  ['HEAD', 404, { http_status: 500 }],
  ['GET', 404, { http_status: 429 }],
  ['GET', 404, { http_status: -1 }],
  ['POST', 503, { http_status: 1000 }],
  ['POST', 404, { http_status: 307 }],
  ['HEAD', 404, { final_url: null }],
  ['HEAD', 404, { http_status: null }],
  ['POST', 200, { http_status: 404 }]
]) {
  test('S5.2 failed ' + method + ' ' + original + ' / ' + JSON.stringify(change) + ' retry=' + retry, async t => {
    const { events, drain, data_dir } = await setup(t, method, original, retry);
    await drain();
    const event = events.find(e => e.type === 'page_result');
    assert.equal(event.data.http_status, Number.parseInt(original));
    assert.equal(event.data.page_status, 'failed');
    assert.equal(event.data.attempt_count, retry ? 2 : 1);
    assert.equal(event.data.error.code === 'BUDGET_EXCEEDED', retry);
    await checkCorruption(events, data_dir, change);
    assert.deepEqual(hits, Array(retry ? 2 : 1).fill(method + ' /' + original));
  });
}

for (const [path, cause] of [['429', 'RATE_LIMITED'], ['200/decode', 'PARSE_ERROR'], ['proxy', 'NETWORK_ERROR']]) {
  test('S5.2 failed POST cannot gain a 2xx after ' + cause, async t => {
    const { events, drain, data_dir, options } = await setup(t, 'POST', path);
    if (path === 'proxy') {
      t.mock.method(ImpitBackend.prototype, 'fetch', async () => {
        throw new CollectorError('NETWORK_ERROR', 'proxy', 'Interrupted transfer.', true);
      });
    }
    await drain();
    assert.equal(events.find(e => e.type === 'attempt_result').data.error.code, cause);
    if (path === '429') {
      assert.equal(events.at(-1).type, 'run_paused');
      events.push(...await Array.fromAsync(resume(events[0].run_id, options)));
      assert.equal(events.find(e => e.type === 'page_result').data.error.code, 'BUDGET_EXCEEDED');
    }
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.http_status, null);
    assert.equal(page.final_url, null);
    await checkCorruption(events, data_dir, { http_status: 200, final_url: page.url });
    assert.deepEqual(hits, path === 'proxy' ? [] : ['POST /' + path]);
  });
}

// Erase both fields in both copies. The attempt still proves that a
// response reached the collector before this failed page was committed.
const erased = { final_url: null, http_status: null };
for (const [method, path, code, robots = false, retry = false] of [
  ['HEAD', '404', 'HTTP_ERROR'], ['HEAD', '403', 'POLICY_DENIED'],
  ['POST', '401', 'AUTH_REQUIRED'], ['GET', '200/challenge', 'BLOCKED'],
  ['POST', '403/challenge', 'BLOCKED'], ['GET', '503', 'HTTP_ERROR', false, true],
  ['POST', '503', 'HTTP_ERROR', false, true],
  ['GET', '200/malformed', 'PARSE_ERROR', true], ['POST', '200', 'CONTENT_INVALID', true],
  ['HEAD', '200', 'CONTENT_INVALID', true]
]) {
  test('S5.2 response evidence / ' + method + ' ' + path + ' cannot lose both fields', async t => {
    const { events, drain, data_dir, options } = await setup(t, method, path, retry);
    options.source.respect_robots_txt = robots;
    if (method === 'HEAD' && path === '200') options.source.extraction.fields.code = ['last_modified'];
    await drain();
    const index = events.findIndex(e => e.type === 'page_result');
    const page = events[index].data;
    assert.equal(events[index - 1].type, 'attempt_result');
    assert.equal(events[index - 1].data.error.code, code);
    assert.equal(page.error.code, retry ? 'BUDGET_EXCEEDED' : code);
    assert.equal(page.http_status, Number.parseInt(path));
    assert.equal(page.final_url, page.url);
    await checkCorruption(events, data_dir, erased);
    assert.deepEqual(hits, [...(robots ? ['GET /robots.txt'] : []), ...Array(retry ? 2 : 1).fill(method + ' /' + path)]);
  });
}

for (const [method, path, retry] of [['GET', '200/malformed', false], ['HEAD', '404', false], ['POST', '503', true]]) {
  test('S5.2 response evidence / ' + method + ' rolls back a lost response but accepts recovery', async t => {
    const { events, drain, data_dir, options } = await setup(t, method, path, retry);
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, ...args) {
      assert.equal(page.http_status, Number.parseInt(path));
      return commit.call(this, { ...page, ...erased }, ...args);
    });
    await assert.rejects(drain(), storage);
    hook.mock.restore();
    assert.equal(events.at(-1).type, 'attempt_result');
    const id = events[0].run_id;
    assert.equal((await readRun(id, { data_dir })).counts.pending_pages, 1);
    const restored = await Array.fromAsync(resume(id, options));
    const page = restored.find(e => e.type === 'page_result').data;
    assert.deepEqual([page.http_status, page.final_url], [null, null]);
    assert.equal(page.error.code, retry ? 'BUDGET_EXCEEDED' : events.at(-1).data.error.code);
    assert.deepEqual(await readRun(id, { data_dir }), restored.at(-1).data);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
    assert.deepEqual(hits, Array(retry ? 2 : 1).fill(method + ' /' + path));
  });
}

for (const [method, policy, code] of [
  ['GET', 503, 'HTTP_ERROR'], ['HEAD', 401, 'AUTH_REQUIRED'], ['POST', 403, 'POLICY_DENIED'],
  ['POST', null, 'POLICY_DENIED']
]) {
  test('S5.2 response evidence / ' + method + ' accepts no page after ' + (policy ?? 'POST redirect'), async t => {
    const { events, drain, data_dir, options } = await setup(t, method, '302/fragment');
    if (policy) {
      robotsStatus = policy;
      options.source.respect_robots_txt = true;
    }
    await drain();
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.error.code, code);
    assert.deepEqual([page.http_status, page.final_url], [null, null]);
    assert.deepEqual(hits, [policy ? 'GET /robots.txt' : 'POST /302/fragment']);
    assert.deepEqual(await readRun(events[0].run_id, { data_dir }), events.at(-1).data);
    assert.equal((await exportRun(events[0].run_id, { data_dir, format: 'json' })).records, 0);
  });
}

// A logical request can count even when no target response reached the
// collector. Leave enough requests in the journal to isolate the stage check.
function failBeforePage(t, options, stage) {
  if (stage === 'scope') {
    options.source.allowed_private_addresses = [];
    return;
  }
  t.mock.method(ImpitBackend.prototype, 'fetch', async function () {
    this.onRequest();
    throw new CollectorError(stage === 'dns' ? 'NETWORK_ERROR' : 'TIMEOUT', stage, 'Transfer stopped.', true);
  });
}

for (const method of ['GET', 'HEAD', 'POST']) {
  for (const [stage, status] of [['scope', 200], ['dns', 204], ['transport', 299]]) {
    test('S5.2 no target response / ' + method + ' ' + stage + ' cannot acquire ' + status, async t => {
      const { events, drain, data_dir, options } = await setup(t, method, 200);
      failBeforePage(t, options, stage);
      await drain();
      const page = events.find(e => e.type === 'page_result').data;
      assert.equal(page.error.stage, stage);
      assert.deepEqual([page.http_status, page.final_url], [null, null]);
      assert.equal(events.at(-1).data.counts.network_requests, 1);
      await checkCorruption(events, data_dir, { http_status: status, final_url: page.url });
      assert.deepEqual(hits, []);
    });
  }
}

for (const method of ['GET', 'HEAD']) {
  test('S5.2 no target response / ' + method + ' rejects a 2xx after a refused redirect', async t => {
    const { events, drain, data_dir } = await setup(t, method, '302/fragment');
    await drain();
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.error.stage, 'scope');
    assert.deepEqual([page.http_status, page.final_url], [null, null]);
    await checkCorruption(events, data_dir, { http_status: 200, final_url: page.url });
    assert.deepEqual(hits, [method + ' /302/fragment']);
  });
}

for (const [method, stage] of [['GET', 'dns'], ['HEAD', 'scope'], ['POST', 'transport']]) {
  test('S5.2 no target response / ' + method + ' rolls back a 2xx after ' + stage + ' and resumes', async t => {
    const retry = stage !== 'scope';
    const { events, drain, data_dir, options } = await setup(t, method, 200, retry);
    failBeforePage(t, options, stage);
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, ...args) {
      return commit.call(this, { ...page, http_status: 200, final_url: page.url }, ...args);
    });
    await assert.rejects(drain(), storage);
    hook.mock.restore();
    const last = events.at(-1);
    assert.equal(last.type, 'attempt_result');
    assert.equal(last.data.error.stage, stage);
    const id = last.run_id;
    assert.equal((await readRun(id, { data_dir })).counts.pending_pages, 1);
    const restored = await Array.fromAsync(resume(id, options));
    const page = restored.find(e => e.type === 'page_result').data;
    assert.deepEqual([page.http_status, page.final_url], [null, null]);
    assert.equal(page.error.code, retry ? 'BUDGET_EXCEEDED' : 'POLICY_DENIED');
    assert.equal(restored.at(-1).data.counts.network_requests, retry ? 2 : 1);
    assert.deepEqual(await readRun(id, { data_dir }), restored.at(-1).data);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
    assert.deepEqual(hits, []);
  });
}

for (const [method, original, changed, retry] of [['HEAD', 404, 200, false], ['POST', 503, 404, true]]) {
  test('S5.2 rolls back a mismatched ' + method + ' failure and settles without refetch', async t => {
    const { events, drain, data_dir, options } = await setup(t, method, original, retry);
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, ...args) {
      return commit.call(this, { ...page, http_status: changed }, ...args);
    });
    await assert.rejects(drain(), storage);
    hook.mock.restore();
    assert.equal(events.at(-1).type, 'attempt_result');
    const id = events[0].run_id;
    assert.equal((await readRun(id, { data_dir })).counts.pending_pages, 1);
    const restored = await Array.fromAsync(resume(id, options));
    const page = restored.find(e => e.type === 'page_result').data;
    assert.equal(page.http_status, null);
    assert.equal(page.final_url, null);
    assert.equal(page.error.code, retry ? 'BUDGET_EXCEEDED' : 'HTTP_ERROR');
    assert.deepEqual(hits, Array(retry ? 2 : 1).fill(method + ' /' + original));
    assert.deepEqual(await readRun(id, { data_dir }), restored.at(-1).data);
  });
}

for (const [method, path, code] of [
  ['POST', '200', 'CONTENT_INVALID'], ['HEAD', '304', 'HTTP_ERROR'],
  ['POST', '403/challenge', 'BLOCKED'], ['GET', '503/challenge', 'BLOCKED'],
  ['POST', '401/challenge', 'AUTH_REQUIRED'], ['HEAD', '403/challenge', 'POLICY_DENIED']
]) {
  test('S5.2 preserves ' + method + ' ' + path + ' as ' + code, async t => {
    const { events, drain, data_dir } = await setup(t, method, path);
    await drain();
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.http_status, Number.parseInt(path));
    assert.equal(page.error.code, code);
    assert.equal((await exportRun(events[0].run_id, { data_dir, format: 'json' })).records, 0);
  });
}
