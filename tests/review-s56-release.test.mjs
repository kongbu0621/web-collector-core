import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {mkdtemp, readFile, readdir, realpath, rm} from 'node:fs/promises';
import {createServer} from 'node:https';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {test} from 'node:test';
import {collect, collectMany, exportRun, readRun, resume} from '../dist/index.js';
import {fixture, source} from './fixture.mjs';

const storage = {code: 'STORAGE_ERROR'};
const rows = events => events.filter(e => e.type === 'record_committed').map(e => e.data);
const pages = events => events.filter(e => e.type === 'page_result').map(e => e.data);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const ndjson = async path => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);

async function root(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 's56-release-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

async function sample(t, attempts = 2) {
  const data_dir = await root(t), site = await fixture();
  t.after(site.close);
  const seed_urls = ['/ok?first', '/ok?second'].map(path => site.base + path);
  const config = source({schema_version: '4', respect_robots_txt: false,
    evidence: {raw: true, max_files: 2, max_bytes: 20000, retain_seconds: 3600},
    limits: {min_interval_ms: 0, max_attempts_per_request: attempts, http_timeout_ms: 10000, run_timeout_ms: 60000}});
  const request = {schema_version: '4', source_id: config.source_id, seed_urls};
  return {data_dir, site, request, config, start: pause_signal => collect(request, {source: config, data_dir, pause_signal})};
}

async function intercept(object, key, wrap, action) {
  const previous = object[key];
  object[key] = wrap(previous);
  syncBuiltinESMExports();
  try { await action(); }
  finally { object[key] = previous; syncBuiltinESMExports(); }
}

async function exported(id, data_dir) {
  const report = await exportRun(id, {data_dir, format: 'json'});
  const bytes = await readFile(join(data_dir, report.path));
  assert.equal(digest(bytes), report.sha256);
  return JSON.parse(bytes);
}

// Use deterministic permission errors here even on a privileged test runner.
// scripts/verify-readonly.mjs separately requires a real POSIX denial.
for (const code of ['EACCES', 'EROFS']) for (const operation of ['collect', 'batch', 'resume', 'export']) {
  test('A21 initialized data directory denies ' + operation + ' / ' + code, async t => {
    const {data_dir, site, request, config, start} = await sample(t);
    const pause = new AbortController(), first = [];
    for await (const e of start(pause.signal)) {
      first.push(e);
      if (e.type === 'page_result') pause.abort();
    }
    assert.equal(first.at(-1).type, 'run_paused');
    const id = first[0].run_id, dir = join(data_dir, 'runs', id);
    const snapshot = await readRun(id, {data_dir});
    assert.equal(snapshot.counts.records, 1);
    assert.deepEqual(await exported(id, data_dir), rows(first));
    const files = async () => Promise.all(['run.sqlite', 'records.jsonl', 'events.jsonl', 'state.json']
      .map(name => readFile(join(dir, name)).then(digest)));
    const before = await files(), outputs = await readdir(join(data_dir, 'exports', id));
    const seen = [];
    await intercept(fs, 'accessSync', access => (path, mode) => {
      if (path === data_dir && (mode & fs.constants.W_OK)) throw Object.assign(new Error('private permission detail'), {code});
      return access(path, mode);
    }, async () => {
      await assert.rejects(async () => {
        if (operation === 'export') return exported(id, data_dir);
        const stream = operation === 'collect' ? start() : operation === 'batch'
          ? collectMany([{source: config, request}], {data_dir}) : resume(id, {data_dir});
        for await (const e of stream) seen.push(e);
      }, storage);
      assert.deepEqual(await readRun(id, {data_dir}), snapshot);
    });
    assert.deepEqual(seen, []);
    assert.deepEqual(await files(), before);
    assert.deepEqual(await readdir(join(data_dir, 'runs')), [id]);
    assert.deepEqual(await readdir(join(data_dir, 'exports', id)), outputs);
    assert.equal(site.hits.length, 1);
    const rest = await Array.fromAsync(resume(id, {data_dir}));
    assert.deepEqual(rows(rest).map(r => r.url), request.seed_urls.slice(1));
    assert.deepEqual(await exported(id, data_dir), [...rows(first), ...rows(rest)]);
    assert.equal(site.hits.length, 2);
  });
}

async function verifyFile(data_dir, entry) {
  const bytes = await readFile(join(data_dir, entry.path));
  assert.equal(bytes.length, entry.bytes);
  assert.equal(digest(bytes), entry.sha256);
  return bytes;
}

const phases = ['open', 'partial', 'sync', 'read', 'close', 'rename', 'root permission'];
if (process.platform !== 'win32') phases.push('directory sync');
for (const phase of phases) for (const attempts of [1, 2]) {
  test('A21 second artifact / ' + phase + ' / attempt limit ' + attempts, async t => {
    const {data_dir, site, request, start} = await sample(t, attempts);
    let files = 0, injected = false, denied = false;
    function fail() {
      injected = true;
      throw Object.assign(new Error('private artifact detail'), {code: phase === 'partial' ? 'ENOSPC' : 'EROFS'});
    }
    const events = [];
    const action = () => assert.rejects(async () => {
      for await (const e of start()) events.push(e);
    }, e => e.code === 'STORAGE_ERROR' && !e.message.includes('private artifact detail'));
    const openFiles = () => intercept(fs.promises, 'open', open => async (path, ...args) => {
      if (String(path).endsWith('.raw.tmp') && ++files === 2) {
        if (phase === 'open') fail();
        const handle = await open(path, ...args);
        if (phase === 'partial') handle.writeFile = async bytes => { await handle.write(bytes.subarray(0, 1)); fail(); };
        if (phase === 'close') {
          const close = handle.close.bind(handle);
          handle.close = async () => { await close(); fail(); };
        }
        if (phase === 'read' || phase === 'sync') handle[phase] = async () => fail();
        if (phase === 'root permission') {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => { await sync(); denied = true; };
        }
        return handle;
      }
      const handle = await open(path, ...args);
      if (phase === 'directory sync' && files === 2 && basename(path) === 'artifacts') handle.sync = async () => fail();
      return handle;
    }, action);
    if (phase === 'root permission') await intercept(fs, 'accessSync', access => (path, mode) => {
      if (denied && path === data_dir && (mode & fs.constants.W_OK)) fail();
      return access(path, mode);
    }, openFiles);
    else if (phase === 'rename') await intercept(fs.promises, 'rename', rename => (path, ...args) => {
      if (files === 2 && String(path).endsWith('.raw.tmp')) fail();
      return rename(path, ...args);
    }, openFiles);
    else await openFiles();

    assert.ok(injected);
    assert.equal(files, 2);
    assert.equal(site.hits.length, 2);
    assert.deepEqual(rows(events).map(r => r.url), request.seed_urls.slice(0, 1));
    assert.equal(pages(events).length, 1);
    assert.equal(events.at(-1).type, 'attempt_started');
    const id = events[0].run_id, dir = join(data_dir, 'runs', id);
    const index = pages(events)[0].evidence.files[0];
    const content = await verifyFile(data_dir, index);
    const names = async () => (await readdir(join(dir, 'artifacts'))).sort();
    const before = await names();
    const published = phase === 'directory sync';
    assert.ok(before.includes(basename(index.path)));
    assert.ok(before.every(name => name.endsWith('.raw')));
    assert.equal(before.length, published ? 2 : 1);
    const interrupted = await readRun(id, {data_dir});
    assert.equal(interrupted.lifecycle_state, 'running');
    assert.equal(interrupted.resumable, true);
    assert.equal(interrupted.counts.succeeded_pages, 1);
    assert.equal(interrupted.counts.pending_pages, 1);
    assert.equal(interrupted.counts.attempts, 2);
    assert.deepEqual(await exported(id, data_dir), rows(events));
    assert.deepEqual(await ndjson(join(dir, 'records.jsonl')), rows(events));
    const rest = await Array.fromAsync(resume(id, {data_dir}));
    const end = await readRun(id, {data_dir});
    assert.deepEqual(end, rest.at(-1).data);
    assert.deepEqual(await verifyFile(data_dir, index), content);
    assert.deepEqual(await ndjson(join(dir, 'events.jsonl')), [...events, ...rest]);
    const all = [...rows(events), ...rows(rest)];
    assert.deepEqual(await ndjson(join(dir, 'records.jsonl')), all);
    assert.deepEqual(await exported(id, data_dir), all);
    assert.equal(end.counts.attempts, site.hits.length);
    assert.equal(end.counts.pending_pages, 0);
    const [page] = pages(rest);
    if (attempts === 1) {
      assert.equal(end.status, 'partial');
      assert.equal(page.error.code, 'BUDGET_EXCEEDED');
      assert.equal(site.hits.length, 2);
      assert.deepEqual(rows(rest), []);
      assert.deepEqual(await names(), before);
    } else {
      assert.equal(end.status, 'success');
      assert.equal(site.hits.length, 3);
      assert.deepEqual(rows(rest).map(r => r.url), request.seed_urls.slice(1));
      assert.equal((await names()).length, 2);
      if (published) {
        assert.deepEqual(await names(), before);
        assert.deepEqual(page.evidence, {files: [], omitted: [{kind: 'raw', reason: 'capacity'}]});
      } else assert.deepEqual(await verifyFile(data_dir, page.evidence.files[0]), content);
    }
  });
}

for (const browser of ['chrome', 'firefox']) for (const method of ['GET', 'HEAD', 'POST', 'auto']) {
  test('A04/A25 untrusted TLS with retry enabled / ' + browser + ' ' + method, async t => {
    const data_dir = await root(t);
    const file = name => readFile(new URL('./tls/fixture-' + name + '.pem', import.meta.url));
    let connected = 0, requests = 0;
    const sockets = new Set();
    const server = createServer({key: await file('key'), cert: await file('cert')}, (_, res) => { requests++; res.end(); });
    server.on('connection', socket => {
      connected++; sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    const endpoint = 'https://127.0.0.1:' + server.address().port + '/catalog';
    const http_request = method === 'POST'
      ? {method, read_only: true, idempotent: true, endpoint, json: {q: 'fixture'}} : {method};
    const config = source({schema_version: '4', respect_robots_txt: false, http: {browser},
      limits: {min_interval_ms: 0, retry_transient_errors: true, retry_base_ms: 1, max_attempts_per_request: 3, http_timeout_ms: 10000},
      ...(method === 'auto' ? {mode: 'auto'} : {http_request,
        extraction: {adapter: 'json', fields: {status: ['status']}, required_fields: ['status']}})});
    const stream = await Array.fromAsync(collect({schema_version: '4', source_id: config.source_id, seed_urls: [endpoint]},
      {source: config, data_dir}));
    const end = stream.at(-1).data;
    assert.ok(connected > 0);
    assert.equal(requests, 0);
    assert.deepEqual(stream.map(e => e.type), ['run_started', 'attempt_started', 'attempt_result', 'page_result', 'run_finished']);
    const attempt = stream[2].data;
    assert.equal(attempt.backend, 'impit');
    assert.equal(attempt.error.code, 'TLS_ERROR');
    assert.equal(attempt.error.retryable, false);
    assert.equal(attempt.not_before, null);
    assert.deepEqual(pages(stream)[0].error, attempt.error);
    assert.equal(end.status, 'failed');
    assert.deepEqual(end.errors, {TLS_ERROR: 1});
    assert.equal(end.counts.attempts, 1);
    assert.deepEqual(await readRun(end.run_id, {data_dir}), end);
    assert.deepEqual(await exported(end.run_id, data_dir), []);
  });
}
