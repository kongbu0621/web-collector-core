import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { collect, readRun, resume } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

async function sandbox(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'policy-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const browser of ['chrome', 'firefox']) for (const method of ['GET', 'HEAD', 'POST']) {
  test('A04/A25 ' + browser + ' ' + method + ' rejects an untrusted TLS peer before HTTP dispatch', async t => {
    const data_dir = await sandbox(t);
    let connections = 0, requests = 0;
    const file = name => fs.readFile(new URL('./tls/fixture-' + name + '.pem', import.meta.url));
    const server = createServer({ key: await file('key'), cert: await file('cert') }, (_, res) => {
      requests++;
      res.end('{}');
    });
    server.on('connection', () => { connections++; });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const endpoint = 'https://127.0.0.1:' + server.address().port + '/catalog';
    const http_request = method === 'POST' ?
      { method, read_only: true, idempotent: true, endpoint, json: { q: 'fixture' } } : { method };
    const config = source({ respect_robots_txt: false, http: { browser }, http_request,
      extraction: { adapter: 'json', fields: { status: ['status'] }, required_fields: ['status'] },
      limits: { min_interval_ms: 0, http_timeout_ms: 5000, max_attempts_per_request: 1 } });
    const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture',
      seed_urls: [endpoint] }, { source: config, data_dir }));
    assert.ok(connections > 0);
    assert.equal(requests, 0);
    assert.deepEqual(events.filter(e => e.type === 'page_result').map(e => e.data.error?.code), ['TLS_ERROR']);
    assert.equal(events.some(e => e.type === 'record_committed'), false);
    assert.equal(events.at(-1).data.status, 'failed');
  });
}

for (const code of ['EROFS', 'ENOSPC']) {
  test('A21 ' + code + ' on second artifact preserves first page and recovers without duplicate records', async t => {
    const data_dir = await sandbox(t);
    const site = await fixture();
    t.after(() => site.close());
    const options = { data_dir, source: source({ evidence: {
      raw: true, max_files: 2, max_bytes: 20000, retain_seconds: 3600,
    } }) };
    const request = { schema_version: '4', source_id: 'fixture',
      seed_urls: ['/ok?first', '/ok?second'].map(path => site.base + path) };
    const open = fs.open, events = [];
    const fault = Object.assign(new Error('private fixture detail'), { code });
    let files = 0;
    try {
      fs.open = async function (path, ...args) {
        if (!String(path).endsWith('.raw.tmp') || ++files !== 2) return open(path, ...args);
        if (code === 'EROFS') throw fault;
        const handle = await open(path, ...args);
        handle.writeFile = async bytes => { await handle.write(bytes.subarray(0, 1)); throw fault; };
        return handle;
      };
      syncBuiltinESMExports();
      await assert.rejects(async () => {
        for await (const event of collect(request, options)) events.push(event);
      }, error => {
        assert.equal(error.code, 'STORAGE_ERROR');
        assert.doesNotMatch(error.message, /private fixture detail/);
        return true;
      });
    } finally { fs.open = open; syncBuiltinESMExports(); }
    assert.equal(files, 2);
    const run_id = events[0].run_id;
    const records = events => events.filter(e => e.type === 'record_committed').map(e => e.data);
    const first = records(events);
    assert.deepEqual(first.map(r => r.url), [request.seed_urls[0]]);
    assert.equal(events.some(e => e.type === 'run_finished'), false);
    const artifact = events.find(e => e.type === 'page_result').data.evidence.files[0];
    const dir = join(data_dir, 'runs', run_id);
    assert.deepEqual(await fs.readdir(join(dir, 'artifacts')), [basename(artifact.path)]);
    const content = await fs.readFile(join(data_dir, artifact.path));
    assert.equal(createHash('sha256').update(content).digest('hex'), artifact.sha256);
    const disk = async () => (await fs.readFile(join(dir, 'records.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(await disk(), first);
    const recovery = await Array.fromAsync(resume(run_id, { data_dir }));
    assert.deepEqual(records(recovery).map(r => r.url), [request.seed_urls[1]]);
    assert.deepEqual(await disk(), [...first, ...records(recovery)]);
    assert.deepEqual(await fs.readFile(join(data_dir, artifact.path)), content);
    assert.equal((await fs.readdir(join(dir, 'artifacts'))).length, 2);
    assert.equal((await readRun(run_id, { data_dir })).status, 'success');
  });
}
