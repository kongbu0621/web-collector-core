import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { collectMany, eventSchema, readRun, resume } from '../dist/index.js';
import { Admission } from '../dist/core/admission.js';
import { source } from './fixture.mjs';

async function setup(t, beforeResponse) {
  const data_dir = await mkdtemp(join(tmpdir(), 'batch-'));
  const hits = [], active = new Map();
  let concurrent = 0, peak = 0, perHost = 0;
  const respond = async (req, res) => {
    const host = req.headers.host;
    hits.push({ path: req.url, at: performance.now(), host });
    peak = Math.max(peak, ++concurrent);
    active.set(host, (active.get(host) ?? 0) + 1);
    perHost = Math.max(perHost, active.get(host));
    if (beforeResponse) await beforeResponse(concurrent);
    await sleep(req.url === '/slow' ? 450 : 70);
    active.set(host, active.get(host) - 1);
    concurrent--;
    if (req.url === '/busy') return res.writeHead(429, { 'retry-after': '60' }).end();
    if (req.url === '/retry' && hits.filter(h => h.path === '/retry').length === 1) res.statusCode = 503;
    res.setHeader('content-type', 'text/html');
    res.end('<h1>OK</h1>');
  };
  const servers = [1,2,3].map(() => createServer(respond));
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })));
    await rm(data_dir, { recursive: true, force: true });
  });
  await Promise.all(servers.map((server, i) => new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.' + (i+1), resolve);
  })));
  function job(id, ip, paths, limits = {}) {
    const host = '127.0.0.' + ip;
    return { source: source({ source_id: id, allowed_hosts: [host], allowed_private_addresses: [host],
      respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: 5000, ...limits } }),
      request: { schema_version: '4', source_id: id, seed_urls: paths.map(p => 'http://' + host + ':' + servers[ip-1].address().port + p) } };
  }
  async function run(jobs, limits, options = {}) {
    const output = await Array.fromAsync(collectMany(jobs, { data_dir, limits, ...options }));
    for (const job of jobs) {
      const events = output.filter(e => e.source_id === job.source.source_id).map(e => e.event);
      for (const [i, e] of events.entries()) { eventSchema.parse(e); assert.equal(e.seq, i + 1); }
      const last = events.at(-1);
      assert.equal((await readRun(last.run_id, { data_dir })).lifecycle_state, last.data.lifecycle_state);
    }
    return output.filter(e => ['run_paused','run_finished'].includes(e.event.type)).map(e => e.event.data);
  }
  return { data_dir, job, run, hits, stats: () => ({ peak, perHost }) };
}

test('A15 global and shared host capacity measured by local server, FIFO across pages', { timeout: 15000 }, async t => {
  // Hold the first responses until both hosts overlap and the same-host peer
  // has joined the real admission queue before /one-more can be submitted.
  const overlap = Promise.withResolvers(), queued = Promise.withResolvers();
  const acquire = Admission.prototype.acquire;
  let sharedAttempts = 0;
  t.mock.method(Admission.prototype, 'acquire', function (hosts, signal) {
    const permit = acquire.call(this, hosts, signal);
    if (hosts.includes('127.0.0.1') && ++sharedAttempts === 2) queued.resolve();
    return permit;
  });
  const ready = Promise.all([overlap.promise, queued.promise]);
  const { job, run, hits, stats } = await setup(t, concurrent => {
    if (concurrent === 2) overlap.resolve();
    return ready;
  });
  const results = await run([job('one', 1, ['/one','/one-more']), job('two', 1, ['/two']),
    job('three', 2, ['/three']), job('four', 3, ['/four'])], { concurrency: 2 }, { signal: t.signal });
  assert.deepEqual(stats(), { peak: 2, perHost: 1 });
  assert.equal(hits.length, 5);
  const paths = hits.map(h => h.path);
  assert.ok(paths.includes('/two') && paths.indexOf('/two') < paths.indexOf('/one-more'));
  assert.ok(results.every(r => r.status === 'success'));
});
test('A15 pacing shared across jobs using the most conservative origin interval', async t => {
  const { job, run, hits } = await setup(t);
  await run([job('first', 1, ['/a'], { min_interval_ms: 160 }), job('second', 1, ['/b'])], { concurrency: 2 });
  assert.equal(hits.length, 2);
  assert.ok(hits[1].at - hits[0].at >= 150);
});
test('A15 one slot released during retry backoff, different host finishes before retry', { timeout: 15000 }, async t => {
  // Start the retrying host first and hold its response until its peer has
  // actually queued. Independent crawler startup has no ordering guarantee.
  const started = Promise.withResolvers(), queued = Promise.withResolvers();
  const acquire = Admission.prototype.acquire;
  t.mock.method(Admission.prototype, 'acquire', async function (hosts, signal) {
    const peer = hosts.includes('127.0.0.2');
    if (peer) await started.promise;
    const permit = acquire.call(this, hosts, signal);
    if (peer) queued.resolve();
    else started.resolve();
    return permit;
  });
  const { job, run, hits } = await setup(t, () => queued.promise);
  const results = await run([job('left', 1, ['/retry'], { retry_transient_errors: true, retry_base_ms: 500 }),
    job('right', 2, ['/right'])], { concurrency: 1 }, { signal: t.signal });
  assert.ok(results.every(r => r.status === 'success'));
  assert.deepEqual(hits.map(h => h.path), ['/retry','/right','/retry']);
});
test('A15 shared 429 prevents sibling dispatch and survives immediate resume, unrelated origin proceeds', async t => {
  const { data_dir, job, run, hits } = await setup(t);
  // Whichever crawler arrives first must cool the shared host. No ordering
  // relative to the independent host is required by the admission contract.
  const results = await run([job('busy', 1, ['/busy']), job('second', 1, ['/busy']), job('free', 2, ['/free'])], { concurrency: 1 });
  assert.deepEqual(hits.map(h => h.path).sort(), ['/busy','/free']);
  assert.equal(results.filter(r => r.status === 'success').length, 1);
  assert.equal(results.filter(r => r.resumable).length, 2);
  const waiting = results.find(r => r.counts.attempts === 0);
  assert.equal(waiting.stop_reason, 'rate_limited');
  assert.ok(Date.parse(waiting.not_before) > Date.now());
  const resumed = await Array.fromAsync(resume(waiting.run_id, { data_dir }));
  assert.equal(resumed.at(-1).data.not_before, waiting.not_before);
  assert.equal(hits.length, 2);
});
test('global attempts cap cannot be exceeded by competing crawlers', async t => {
  const { job, run, hits } = await setup(t);
  const summaries = await run([job('first', 1, ['/a','/b']), job('second', 2, ['/c','/d'])], { max_total_attempts: 2 });
  assert.equal(hits.length, 2);
  assert.equal(summaries.reduce((n,r) => n + r.counts.attempts, 0), 2);
  assert.ok(summaries.every(r => r.coverage === 'capped' && r.errors.BUDGET_EXCEEDED));
});
for (const action of ['pause','cancel','break']) test('waiting admission handles ' + action + ' and releases all SQLite writers', { timeout: 15000 }, async t => {
  const { data_dir, job } = await setup(t), ids = new Set(), stop = new AbortController(), ends = [];
  const options = { data_dir, limits: { concurrency: 1 }, [action === 'pause' ? 'pause_signal' : 'signal']: stop.signal };
  for await (const {event} of collectMany([job('a', 1, ['/slow']), job('b', 2, ['/b'])], options)) {
    ids.add(event.run_id);
    if (ids.size === 2) {
      if (action === 'break') break;
      stop.abort();
    }
    if (event.type === 'run_finished' || event.type === 'run_paused') ends.push(event.data.lifecycle_state);
  }
  assert.equal(ids.size, 2);
  if (action !== 'break') assert.deepEqual(ends, Array(2).fill(action === 'pause' ? 'paused' : 'cancelled'));
  for (const id of ids) {
    const result = await readRun(id, { data_dir });
    if (result.resumable) assert.equal((await Array.fromAsync(resume(id, { data_dir }))).at(-1).data.status, 'success');
  }
});
test('invalid duplicate sources and impossible browser reservation fail before network', async t => {
  const { job, run, hits } = await setup(t), item = job('single', 1, ['/a']);
  await assert.rejects(run([item, item]), { code: 'CONFIG_INVALID' });
  item.source.mode = 'auto';
  await assert.rejects(run([item], { max_browsers: 1 }), { code: 'CONFIG_INVALID' });
  assert.equal(hits.length, 0);
});
test('CLI batch envelopes preserve source ID and per-run sequence', async t => {
  const { job, data_dir } = await setup(t), file = join(data_dir,'jobs.json');
  await writeFile(file, JSON.stringify({ jobs: [job('one', 1, ['/a']), job('two', 2, ['/b'])] }));
  const { stdout } = await promisify(execFile)(process.execPath, ['dist/cli/index.js','batch','--jobs',file,'--data-dir',data_dir]);
  const events = stdout.trim().split('\n').map(JSON.parse);
  for (const name of ['one','two']) {
    const subset = events.filter(e => e.source_id === name);
    assert.equal(subset.at(-1).event.data.status, 'success');
    subset.forEach(({event},i) => assert.equal(eventSchema.parse(event).seq, i + 1));
  }
});
