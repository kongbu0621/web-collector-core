import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm, readdir, symlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, resume, validateConfig, eventSchema, hash } from '../dist/index.js';
import { source } from './fixture.mjs';

const hits = [], secret = 'local-only-fixture-grant';
let root, base, grantPath;
const server = http.createServer(async (req, res) => {
  let body = ''; for await (const part of req) body += part;
  hits.push({ agent: req.headers['user-agent'], method: req.method, url: req.url, auth: req.headers.authorization, body, cookie: req.headers.cookie });
  if (req.url === '/robots.txt') return res.writeHead(404).end();
  if (req.url === '/move') return res.writeHead(307, { location: '/unapproved' }).end();
  if (req.url === '/retry' && hits.filter(h => h.url === '/retry').length === 1) return res.writeHead(503).end();
  if (req.url === '/pause' && hits.filter(h => h.url === '/pause').length === 1) return res.writeHead(429, { 'retry-after': '0' }).end();
  if (req.url === '/deny') return res.writeHead(401).end();
  res.setHeader('content-type', 'application/json');
  res.setHeader('set-cookie', 'ignored=demo');
  if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': '90000000', 'x-private': secret }).end();
  res.end(req.url === '/reflect' ? '{"value":"\\u006c' + secret.slice(1) + '"}' : '{"value":"ok"}');
});
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  root = await mkdtemp(join(tmpdir(), 'local-api-'));
  grantPath = join(root, 'grant.json');
  process.env.COLLECTOR_LOCAL_FIXTURE = secret;
});
after(async () => {
  delete process.env.COLLECTOR_LOCAL_FIXTURE;
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});
const api = extra => source({ extraction: { adapter: 'json', fields: { value: ['value'] }, required_fields: ['value'] }, ...extra });
const post = (path, json = { q: '示例' }) => ({ method: 'POST', endpoint: base + path, json, read_only: true, idempotent: true });
const ref = { id: 'local', version: '1' };
async function grant(path, value_from = { env: 'COLLECTOR_LOCAL_FIXTURE' }) {
  await writeFile(grantPath, JSON.stringify({ ...ref, source_id: 'fixture', method: 'GET', url: base + path, value_from }));
}
async function run(path, extra, options = {}) {
  hits.length = 0;
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [base + path, base + path] },
    { data_dir: root, source: api(extra), credential_manifest: grantPath, ...options }));
  for (const event of events) eventSchema.parse(event);
  assert.ok(!JSON.stringify(events).includes(secret));
  return { events, summary: events.at(-1).data, page: events.find(e => e.type === 'page_result')?.data,
    record: events.find(e => e.type === 'record_committed')?.data };
}
test('HEAD uses anonymous robots GET and whitelisted metadata only, including large content-length', async () => {
  const { page, record } = await run('/data', { http_request: { method: 'HEAD' },
    extraction: { adapter: 'json', fields: { status: ['status'], bytes: ['content_length'] }, required_fields: ['status', 'bytes'] } });
  assert.deepEqual(hits.map(h => h.method), ['GET', 'HEAD']);
  assert.equal(page.request_id, hash(['fixture', 'HEAD', base + '/data']));
  assert.deepEqual(record.payload, { status: 200, bytes: '90000000' });
});
test('read-only POST preserves canonical bytes on retry and scopes queue and records by body', async () => {
  const first = await run('/retry', { http_request: post('/retry', { z: 0, a: '示例' }),
    limits: { ...source().limits, retry_transient_errors: true, retry_base_ms: 1 } });
  assert.deepEqual(hits.map(h => h.method), ['GET', 'POST', 'POST']);
  assert.deepEqual(hits.map(h => h.body), ['', '{"a":"示例","z":0}', '{"a":"示例","z":0}']);
  assert.equal(first.record.payload.value, 'ok');
  const second = await run('/retry', { http_request: post('/retry'), limits: { ...source().limits, retry_transient_errors: true, retry_base_ms: 1 } });
  assert.notEqual(first.page.request_id, second.page.request_id);
  assert.notEqual(first.record.record_key, second.record.record_key);
});
test('POST scope, declaration, mode, sensitive keys and redirects are fail-closed', async () => {
  for (const invalid of [{ ...post('/data'), idempotent: false }, post('/data', { token: 'bad' }), { method: 'DELETE' }, post('/other')])
    await assert.rejects(run('/data', { http_request: invalid }), { code: 'CONFIG_INVALID' });
  assert.throws(() => validateConfig(source({ http_request: post('/data'), mode: 'auto' })), { code: 'CONFIG_INVALID' });
  const { page } = await run('/move', { http_request: post('/move') });
  assert.equal(page.error.code, 'POLICY_DENIED');
  assert.deepEqual(hits.map(h => h.url), ['/robots.txt', '/move']);
});
test('grant is separate, scoped and never forwarded to robots, redirect, session or event', async () => {
  for (const [path, code] of [['/data', undefined], ['/move','POLICY_DENIED'], ['/deny','AUTH_REQUIRED'], ['/reflect','POLICY_DENIED']]) {
    await grant(path);
    const { events, page, summary } = await run(path, { credential_ref: ref });
    assert.equal(page.error?.code, code);
    assert.equal(summary.counts.records, code ? 0 : 1);
    assert.deepEqual(hits.map(h => h.auth), [undefined, 'Bearer ' + secret]);
    const dir = join(root, 'runs', events[0].run_id);
    for (const name of await readdir(dir, { recursive: true, withFileTypes: true }))
      if (name.isFile()) assert.ok(!(await readFile(join(name.parentPath, name.name))).includes(secret));
  }
});
test('ungranted endpoint, missing manifest and incompatible session rejected before request', async () => {
  await grant('/other');
  for (const options of [{}, { credential_manifest: undefined }]) {
    await assert.rejects(run('/data', { credential_ref: ref }, options), { code: 'AUTH_REQUIRED' });
    assert.deepEqual(hits, []);
  }
  assert.throws(() => validateConfig(api({ credential_ref: ref, session_ref: 'shared' })), { code: 'CONFIG_INVALID' });
});
test('private regular file required for file grants, otherwise fail closed', async () => {
  const file = join(root, 'private');
  await writeFile(file, secret + '\n', { mode: 0o600 });
  await grant('/data', { file });
  if (process.platform === 'win32') {
    await assert.rejects(run('/data', { credential_ref: ref }), { code: 'AUTH_REQUIRED' });
    return;
  }
  assert.equal((await run('/data', { credential_ref: ref })).summary.status, 'success');
  await chmod(file, 0o644);
  await assert.rejects(run('/data', { credential_ref: ref }), { code: 'AUTH_REQUIRED' });
  await chmod(file, 0o600);
  await symlink(file, file + '-link');
  await grant('/data', { file: file + '-link' });
  await assert.rejects(run('/data', { credential_ref: ref }), { code: 'AUTH_REQUIRED' });
});
test('429 resume requires the grant again and preserves the pending job', async () => {
  await grant('/pause');
  const { events, summary } = await run('/pause', { credential_ref: ref });
  assert.equal(summary.resumable, true);
  const id = events[0].run_id;
  await assert.rejects(Array.fromAsync(resume(id, { data_dir: root })), { code: 'AUTH_REQUIRED' });
  const end = await Array.fromAsync(resume(id, { data_dir: root, credential_manifest: grantPath }));
  assert.equal(end.at(-1).data.status, 'success');
  assert.equal(end.at(-1).data.counts.attempts, 2);
});

test('A04 local HTTP observation matches both selected profiles, independent of response payload', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const { summary } = await run('/data', { http: { browser } });
    assert.equal(summary.status, 'success');
    assert.deepEqual(hits.map(hit => hit.url), ['/robots.txt', '/data']);
    for (const hit of hits) assert.match(hit.agent, browser === 'chrome' ? /Chrome\// : /Firefox\//);
  }
});

test('CLI explicit local grant works without exposing the credential to NDJSON or stderr', async () => {
  await grant('/data');
  const config = join(root, 'source.json'), request = join(root, 'request.json');
  await writeFile(config, JSON.stringify(api({ credential_ref: ref })));
  await writeFile(request, JSON.stringify({ schema_version: '4', source_id: 'fixture', seed_urls: [base + '/data'] }));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['dist/cli/index.js', 'collect',
    '--source', config, '--request', request, '--data-dir', root, '--credentials', grantPath]);
  assert.ok(!(stdout + stderr).includes(secret));
  assert.equal(JSON.parse(stdout.trim().split('\n').at(-1)).data.status, 'success');
  assert.equal(hits.at(-1).auth, 'Bearer ' + secret);
});

test('explicit 401 invalidation drops persisted state and prevents stale saves', async () => {
  const spec = { session_ref: 'invalid', session_clear_on_auth_failure: true };
  await run('/data', spec);
  const path = join(root, 'sessions', 'fixture', 'impit', 'invalid', 'state.json');
  assert.ok((await readFile(path)).length > 0);
  assert.equal((await run('/deny', spec)).page.error.code, 'AUTH_REQUIRED');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});
