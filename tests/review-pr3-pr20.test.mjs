import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, readdir, rm, symlink, mkdir, rename, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { collect, collectMany, resume, readRun, validateConfig, planCleanup, executeCleanup, pruneLocal } from '../dist/index.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { RunStore } from '../dist/storage/run-store.js';
import { retryAfter } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

async function local(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-review-'));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, cookie: req.headers.cookie });
    if (req.url === '/robots.txt') return res.writeHead(200, { 'set-cookie': 'robots=1; Path=/' }).end('User-agent: *\nAllow: /');
    if (req.url === '/session') res.setHeader('set-cookie', 'user=active; Path=/');
    if (req.url === '/401') return res.writeHead(401).end(Buffer.from([255]));
    if (req.url === '/expire') return res.writeHead(401, { 'set-cookie': 'user=; Max-Age=0; Path=/' }).end();
    if (req.url === '/429') return res.writeHead(429, { 'retry-after': '60' }).end('oversized');
    if (req.url === '/huge') return res.writeHead(429, { 'retry-after': '9'.repeat(40) }).end();
    if (req.url === '/limited') return res.writeHead(429, { 'retry-after': '60' }).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>fixture</h1>');
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(data_dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  function job(path, extra = {}) {
    const config = source({ respect_robots_txt: false, ...extra });
    return { source: config, request: { schema_version: '4', source_id: config.source_id,
      seed_urls: ['http://127.0.0.1:' + server.address().port + path] } };
  }
  function run(path, extra, options) {
    const { source, request } = job(path, extra);
    return Array.fromAsync(collect(request, { data_dir, source, ...options }));
  }
  return { data_dir, hits, job, run };
}

for (const [name, extra] of [
  ['discovery', { discovery: { include_path_prefixes: ['//['] } }],
  ['POST', { read_only_post_endpoints: [{host:'127.0.0.1', path_prefix:'//['}] }],
]) test(name + ' rejects an invalid URL prefix with a classified configuration error', () => {
  assert.throws(() => validateConfig(source(extra)), { code: 'CONFIG_INVALID', stage: 'config' });
});

test('an explicit blank cleanup selector or retention must never broaden an apply operation', async t => {
  const { data_dir, run } = await local(t);
  const id = (await run('/ok'))[0].run_id;
  for (const args of [['--run-id', '', '--retain-days', '0'], ['--retain-days', '  '],
    ['--retain-days', '0x0'], ['--retain-days', '7', '--retain-days', '0']]) {
    const result = spawnSync(process.execPath, ['dist/cli/index.js', 'cleanup', '--apply', '--data-dir', data_dir, ...args], { encoding:'utf8' });
    assert.equal(result.status, 2, result.stdout);
    assert.equal(JSON.parse(result.stdout).error.code, 'CONFIG_INVALID');
    assert.equal((await readRun(id, { data_dir })).status, 'success');
  }
});

const evidence = { raw: true, max_files: 5, max_bytes: 1024, retain_seconds: 172800 };
test('full cleanup accepts only owned evidence and protects foreign entries and linked files', async t => {
  const { data_dir, run } = await local(t);
  const events = await run('/ok', { evidence });
  const id = events[0].run_id, dir = join(data_dir, 'runs', id, 'artifacts');
  const options = { data_dir, run_ids: [id], retain_days: 0 };
  const preview = async () => (await planCleanup(options)).entries.find(e => e.run_id === id);
  const [name] = await readdir(dir);
  assert.equal((await preview()).decision, 'candidate');
  await rename(join(dir, name), join(dir, name + '.tmp'));
  assert.equal((await preview()).decision, 'candidate');
  const extra = join(dir, 'foreign');
  await writeFile(extra, 'keep');
  assert.equal((await preview()).reason, 'unknown_entry');
  if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  assert.equal(await readFile(extra, 'utf8'), 'keep');
  await rm(extra);
  await link(join(dir, name + '.tmp'), join(dir, name));
  assert.equal((await preview()).reason, 'unsafe_entry');
  await rm(join(dir, name));
  await mkdir(join(dir, name));
  assert.equal((await preview()).decision, 'protected');
  await rm(join(dir, name), { recursive: true });
  if (process.platform === 'linux') {
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 1);
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  }
});

test('pruning the last artifact leaves a cleanable terminal run', async t => {
  const { data_dir, run } = await local(t);
  const events = await run('/ok', { evidence: { ...evidence, retain_seconds: 1 } });
  const run_id = events[0].run_id;
  await wait(1050);
  assert.equal((await pruneLocal({ data_dir, target: {run_id}, apply: true })).removed, 1);
  assert.equal((await planCleanup({data_dir, retain_days: 0})).totals.candidates, 1);
});

test('source retention is anchored at the original start across pause and resume', async t => {
  const { data_dir, run } = await local(t);
  const paused = AbortSignal.abort();
  const first = await run('/ok', { evidence, retention: {source_max_days:1} }, { pause_signal: paused });
  const again = await Array.fromAsync(resume(first[0].run_id, {data_dir}));
  const [file] = again.find(e => e.type === 'page_result').data.evidence.files;
  assert.equal(Date.parse(file.expires_at), Date.parse(first[0].timestamp) + 86400000);
});

test('a malformed expired session stays protected during explicit prune', async t => {
  const { data_dir, run } = await local(t);
  await run('/session', { session_ref: 'review' });
  const path = join(data_dir, 'sessions', 'fixture', 'impit', 'review', 'state.json');
  const broken = JSON.parse(await readFile(path, 'utf8'));
  delete broken.state;
  broken.expires_at = 1;
  await writeFile(path, JSON.stringify(broken));
  await assert.rejects(pruneLocal({data_dir, target:{source_id:'fixture',backend:'impit',session_ref:'review'},apply:true}), {code:'STORAGE_ERROR'});
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), broken);
});

test('consumer return propagates an independent producer storage failure after joining', async t => {
  const { data_dir, job } = await local(t);
  const { request, source } = job('/ok');
  const snapshot = RunStore.prototype.snapshot;
  let failed = false;
  t.mock.method(RunStore.prototype, 'snapshot', async function(name, ...args) {
    if (name === 'state.json' && this.seq > 0) {
      failed = true;
      throw new CollectorError('STORAGE_ERROR', 'fixture', 'Ending snapshot failed.');
    }
    return snapshot.call(this, name, ...args);
  });
  const it = collect(request, {data_dir, source});
  const first = (await it.next()).value;
  assert.equal(first.type,'run_started');
  await assert.rejects(it.return(), {code:'STORAGE_ERROR'});
  assert.ok(failed);
  assert.equal((await readRun(first.run_id, {data_dir})).resumable, true);
});

test('a malformed 401 invalidates the saved session without decoding its body', async t => {
  const { data_dir, run, hits } = await local(t);
  const config = {session_ref:'review',session_clear_on_auth_failure:true};
  await run('/session', config);
  const events = await run('/401', config);
  assert.match(hits.at(-1).cookie, /user=active/);
  assert.equal(events.find(e=>e.type==='attempt_result').data.error.code,'AUTH_REQUIRED');
  assert.equal(events.find(e=>e.type==='page_result').data.http_status,401);
  await assert.rejects(readFile(join(data_dir,'sessions','fixture','impit','review','state.json')), {code:'ENOENT'});
  await run('/ok', config);
  assert.equal(hits.at(-1).cookie,undefined);
});

test('anonymous robots responses cannot seed cookies for a target request', async t => {
  const { run, hits } = await local(t);
  await run('/ok', { respect_robots_txt:true });
  assert.deepEqual(hits.map(h=>h.path), ['/robots.txt','/ok']);
  assert.equal(hits[1].cookie, undefined);
});

test('target cookie expiry is honored on 401 even without whole-session invalidation', async t => {
  const { run, hits } = await local(t);
  const config = { session_ref:'server-expiry' };
  await run('/session', config);
  await run('/expire', config);
  await run('/ok', config);
  assert.match(hits[1].cookie, /user=active/);
  assert.equal(hits[2].cookie, undefined);
});

for (const path of ['/429','/huge']) test(path + ' preserves a valid cooling deadline through immediate resume', async t => {
  const { data_dir, run, hits } = await local(t);
  const events = await run(path, {limits: {min_interval_ms:0, max_response_bytes:2}});
  const last = events.at(-1);
  assert.equal(last.type, 'run_paused');
  assert.equal(last.data.stop_reason, 'rate_limited');
  assert.equal(last.data.not_before, events.find(e=>e.type==='attempt_result').data.not_before);
  assert.ok(Date.parse(last.data.not_before) > Date.now());
  const next = await Array.fromAsync(resume(last.run_id, {data_dir}));
  assert.equal(next.at(-1).data.not_before,last.data.not_before);
  assert.equal(hits.length,1);
});

test('malformed delay seconds are not parsed as calendar dates or immediate retries', () => {
  for (const value of ['-1','+1','0.5','1e3']) assert.equal(retryAfter(value), null);
  assert.equal(retryAfter('0'),0);
  assert.equal(retryAfter(' 1 '),1000);
  assert.equal(retryAfter('Sun, 06 Nov 1994 08:49:37 GMT'),0);
});

test('shared cooldown uses exactly the journal deadline despite delayed delivery and a spent budget', async t => {
  const { data_dir, hits, job } = await local(t);
  const append = RunStore.prototype.appendEvent;
  t.mock.method(RunStore.prototype, 'appendEvent', async function(event, ...args) {
    const result = await append.call(this, event, ...args);
    if (event.type === 'attempt_result') await wait(80);
    return result;
  });
  for (const max_total_attempts of [10,1]) {
    const jobs = ['one','two'].map(source_id=>job('/limited',{source_id}));
    const events = await Array.fromAsync(collectMany(jobs,{data_dir,limits:{max_total_attempts}}));
    const deadline = events.find(({event}) => event.type==='attempt_result').event.data.not_before;
    const paused = events.filter(({event})=>event.type==='run_paused');
    assert.equal(paused.length,2);
    for (const {event} of paused) {
      assert.equal(event.data.not_before,deadline);
      assert.equal((await readRun(event.run_id,{data_dir})).not_before,deadline);
    }
  }
  assert.equal(hits.length,2);
});

test('doctor rejects a data directory through a package alias before mkdir', async t => {
  const { data_dir } = await local(t);
  const alias = join(data_dir, 'alias');
  await symlink(process.cwd(), alias, 'junction');
  const path = join(alias, 'review-' + crypto.randomUUID());
  const { capabilities } = await import('../dist/index.js');
  assert.deepEqual((await capabilities({data_dir:path})).data_directory, {checked:true,writable:false});
  await assert.rejects(readdir(path), {code:'ENOENT'});
});

test('no new evidence is retained if the source deadline is past', async t => {
  const { data_dir, run } = await local(t);
  const [first] = await run('/ok', { evidence, retention:{source_max_days:1} }, {pause_signal:AbortSignal.abort()});
  const db = new DatabaseSync(join(data_dir, 'runs', first.run_id, 'run.sqlite'));
  try {
    first.timestamp = new Date(Date.now() - 2 * 86400000).toISOString();
    db.prepare('UPDATE events SET json=? WHERE seq=1').run(JSON.stringify(first));
  } finally { db.close(); }
  const events = await Array.fromAsync(resume(first.run_id, {data_dir}));
  assert.deepEqual(events.find(e=>e.type==='page_result').data.evidence, {
    files:[], omitted:[{kind:'raw',reason:'not_applicable'}]
  });
  assert.equal(events.at(-1).data.status, 'success');
});

test('an unconfigured artifacts directory stays protected during complete cleanup', async t => {
  const { data_dir, run } = await local(t);
  const id = (await run('/ok'))[0].run_id;
  await mkdir(join(data_dir, 'runs', id, 'artifacts'));
  const preview = await planCleanup({data_dir,retain_days:0});
  assert.equal(preview.entries.find(e=>e.run_id===id).reason,'unknown_entry');
});

test('Python consumer checks requested sources, run identity and terminal metadata independently of exit 0', async t => {
  const { data_dir, job, run } = await local(t);
  const cli = join(data_dir, 'mock.mjs'), jobs = join(data_dir,'jobs.json');
  const events = await run('/ok');
  const invoke = async (rows, ...args) => {
    await writeFile(cli, 'for (const event of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(event));');
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py','--data-dir',data_dir,'--cli',cli,...args], { encoding:'utf8',timeout:10000 });
    assert.ifError(result.error);
    return result.status;
  };
  const sourceFile = join(data_dir, 'source.json');
  await writeFile(sourceFile, JSON.stringify(job('/ok').source));
  await writeFile(jobs, JSON.stringify({jobs:[job('/ok'),job('/ok',{source_id:'missing'})]}));
  assert.equal(await invoke(events, '--source',sourceFile), 0);
  assert.notEqual(await invoke(events.map(event=>({source_id:'fixture',event})), '--jobs',jobs), 0);
  assert.notEqual(await invoke(events, '--run-id',crypto.randomUUID()), 0);
  for (const change of [{run_id:crypto.randomUUID()}, {seq:1}, {status:null}, {lifecycle_state:'cancelled'}]) {
    const copy = structuredClone(events);
    Object.assign(copy.at(-1).data,change);
    assert.notEqual(await invoke(copy,'--source',sourceFile), 0);
  }
});
