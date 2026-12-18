import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, appendFile, rm, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, readRun, eventSchema } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { CollectorError } from '../dist/index.js';
import { LocalLock } from '../dist/storage/local-lock.js';
import { fixture, source } from './fixture.mjs';
let root, site;
before(async () => { root = await mkdtemp(join(tmpdir(), 'collector-recovery-')); site = await fixture(); });
after(async () => { await site.close(); await rm(root, { recursive: true, force: true }); });
const request = paths => ({ schema_version: '3', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) });
const drain = async iterator => { const events = []; for await (const event of iterator) { eventSchema.parse(event); events.push(event); } return events; };
const restart = id => drain(resume(id, { data_dir: root }));
async function pausedRun(paths = ['/ok', '/query?id=resumed'], config = source()) {
  const pause = new AbortController(); const events = [];
  for await (const event of collect(request(paths), { source: config, data_dir: root, pause_signal: pause.signal })) {
    events.push(event); if (event.type === 'record_committed') pause.abort();
  }
  assert.equal(events.at(-1).type, 'run_paused'); return events;
}
async function subprocess(args, onEvent) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli/index.js', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const events = []; let pending = '', stderr = '';
    child.stdout.on('data', chunk => { pending += chunk; while (pending.includes('\n')) { const n = pending.indexOf('\n'); const line = pending.slice(0,n); pending = pending.slice(n+1); if (line) { const e = JSON.parse(line); events.push(e); onEvent?.(e, child); } } });
    child.stderr.on('data', chunk => stderr += chunk); child.on('error', reject);
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Subprocess timed out: ' + stderr)); }, 15000);
    child.on('close', (code, signal) => { clearTimeout(timeout); resolve({ code, signal, events, stderr }); });
  });
}
async function killAt(type, paths, config = source()) {
  const suffix = crypto.randomUUID(); const s = join(root, suffix+'-source.json'), r = join(root, suffix+'-request.json');
  await writeFile(s, JSON.stringify(config)); await writeFile(r, JSON.stringify(request(paths)));
  const result = await subprocess(['collect', '--source', s, '--request', r, '--data-dir', root], (e,c) => { if (e.type === type) c.kill('SIGKILL'); });
  assert.equal(result.signal, 'SIGKILL', result.stderr); return result.events[0].run_id;
}
test('pause/resume keeps run ID, durable sequence, records, budgets and prior queues', async () => {
  const start = site.hits.length; const before = await pausedRun(); const id = before[0].run_id;
  const a = before.at(-1).data; assert.equal(a.status, null); assert.equal(a.counts.succeeded_pages, 1); assert.equal(a.counts.pending_pages, 1);
  assert.deepEqual(await readRun(id, { data_dir: root }), a);
  const queues = await readdir(join(root, 'runs', id, 'crawlee'));
  const after = await restart(id); const b = after.at(-1).data;
  assert.equal(after[0].type, 'run_resumed'); assert.equal(after[0].seq, before.at(-1).seq + 1);
  assert.equal(b.status, 'success'); assert.equal(b.counts.attempts, 2); assert.equal(b.counts.records, 2); assert.ok(b.elapsed_ms >= a.elapsed_ms);
  assert.ok(after.every(e => e.run_id === id));
  assert.equal(site.hits.slice(start).filter(h => h.url === '/ok').length, 1);
  const disk = (await readFile(join(root, b.output.events), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(disk.map(e => e.seq), disk.map((_,i) => i+1)); assert.equal(disk.length, b.seq);
  const newQueues = await readdir(join(root, 'runs', id, 'crawlee')); assert.equal(newQueues.length, queues.length+1); assert.ok(queues.every(q => newQueues.includes(q)));
  await assert.rejects(() => restart(id), { code: 'RESUME_INCOMPATIBLE' });
});
test('SIGKILL after committed output resumes without re-fetching that page or duplicating records', async () => {
  const start = site.hits.length; const id = await killAt('record_committed', ['/ok', '/query?id=crashed']);
  const old = await readRun(id, { data_dir: root }); assert.equal(old.lifecycle_state, 'running'); assert.equal(old.counts.succeeded_pages, 1);
  await appendFile(join(root, old.output.records), '{torn'); await appendFile(join(root, old.output.events), '\x00torn');
  const events = await restart(id); assert.equal(events.at(-1).data.status, 'success');
  const records = (await readFile(join(root, old.output.records), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 2); assert.equal(new Set(records.map(r => r.record_key)).size, 2);
  assert.equal(site.hits.slice(start).filter(h => h.url === '/ok').length, 1);
});
test('crash before fetch consumes an attempt; resume cannot obtain a free attempt', async () => {
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, max_attempts_per_request: 1, max_total_attempts: 1 } });
  const id = await killAt('attempt_started', ['/slow'], config); const old = await readRun(id, { data_dir: root }); assert.equal(old.counts.attempts, 1);
  const hits = site.hits.length; const events = await restart(id); const summary = events.at(-1).data;
  assert.equal(summary.status, 'failed'); assert.equal(summary.counts.attempts, 1); assert.equal(summary.errors.BUDGET_EXCEEDED, 1); assert.equal(site.hits.length, hits);
});
test('crash retains reserved runtime; resume cannot reset the run deadline', async () => {
  const id = await killAt('attempt_started', ['/slow'], source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 300 } }));
  const old = await readRun(id, { data_dir: root }); assert.equal(old.elapsed_ms, 300);
  const hits = site.hits.length; const events = await restart(id); assert.equal(events.at(-1).data.status, 'failed'); assert.equal(events.at(-1).data.counts.attempts, 1); assert.equal(site.hits.length, hits);
});
test('writer lock rejects another process while owned, and is released on process death', async () => {
  const lockPath = join(root, 'lock-fixture.sqlite'); const lock = new LocalLock(); await lock.acquire(lockPath);
  const second = new LocalLock(); await assert.rejects(() => second.acquire(lockPath), { code: 'RESUME_INCOMPATIBLE' }); lock.close();
  await second.acquire(lockPath); second.close(); assert.equal((await stat(lockPath)).mode & 0o777, 0o600);
  const id = await killAt('attempt_started', ['/ok']); assert.equal((await restart(id)).at(-1).data.status, 'success');
});
test('simultaneous resume cannot steal the run lock', async () => {
  const before = await pausedRun(['/ok', '/slow']); const id = before[0].run_id;
  const first = resume(id, { data_dir: root }); assert.equal((await first.next()).value.type, 'run_resumed');
  try { const other = await subprocess(['resume', '--run-id', id, '--data-dir', root]); assert.equal(other.code, 4); assert.equal(other.events[0].error.code, 'RESUME_INCOMPATIBLE'); }
  finally { await first.return(); }
});
test('429 pauses the request; early resume sends nothing and later resume honors cooldown', async t => {
  const before = await drain(collect(request(['/rate-once?id='+crypto.randomUUID(), '/ok']), { source: source(), data_dir: root }));
  const a = before.at(-1).data; assert.equal(a.lifecycle_state, 'paused'); assert.equal(a.counts.pending_pages, 2); assert.equal(a.counts.failed_pages, 0);
  const hits = site.hits.length, until = Date.parse(a.not_before), pausedAt = Date.parse(before.at(-1).timestamp);
  // Test both early calls at the last millisecond before admission, even on
  // a slow host where teardown may have consumed the entire Retry-After.
  const clock = t.mock.method(Date, 'now', () => until - 1);
  try {
    const early = await restart(a.run_id);
    assert.deepEqual(early.map(e => e.type), ['run_paused']);
    assert.equal(early[0].data.counts.attempts, 1);
    assert.equal(early[0].data.not_before, a.not_before);
    assert.equal(site.hits.length, hits);
    const repaused = await drain(resume(a.run_id, { data_dir: root, pause_signal: AbortSignal.abort() }));
    assert.deepEqual(repaused.map(e => e.type), ['run_paused']);
    assert.equal(repaused[0].data.not_before, a.not_before);
    assert.equal(site.hits.length, hits);
  } finally { clock.mock.restore(); }
  // The cooldown starts at the response. Paused time starts later, when
  // run_paused is committed, and repeated early replies must not reset it.
  const ready = Math.max(until, pausedAt + 1000);
  await new Promise(r => setTimeout(r, Math.max(0, ready - Date.now()) + 30));
  const after = await restart(a.run_id), end = after.at(-1).data;
  assert.equal(after[0].type, 'run_resumed');
  const resumedAt = Date.parse(after[0].timestamp);
  assert.ok(resumedAt >= until);
  assert.equal(end.status, 'success');
  assert.equal(end.counts.attempts, 3);
  assert.ok(end.paused_ms > 900);
  assert.equal(end.paused_ms, resumedAt - pausedAt);
});
test('optional transient retries are bounded, wait, and never retry policy denials', async () => {
  const config = source({ limits: { min_interval_ms: 0, retry_transient_errors: true, retry_base_ms: 60, max_retry_delay_ms: 100, max_attempts_per_request: 2 } });
  const start = site.hits.length;
  const result = await drain(collect(request(['/retry-once?id='+crypto.randomUUID(), '/denied', '/status/500']), { source: config, data_dir: root }));
  const pages = result.filter(e=>e.type==='page_result').map(e=>e.data);
  assert.deepEqual(pages.map(p=>p.attempt_count), [2,1,2]); assert.equal(pages[0].page_status, 'success'); assert.equal(pages[2].error.code, 'BUDGET_EXCEEDED');
  const hits = site.hits.slice(start).filter(h=>h.url.startsWith('/retry-once')); assert.equal(hits.length,2); assert.ok(hits[1].time-hits[0].time>=50);
});
test('source drift and journal binding drift refuse resume; damaged derived files are reconstructible', async () => {
  const before = await pausedRun(); const id = before[0].run_id;
  await assert.rejects(() => drain(resume(id, { data_dir: root, source: source({ source_version: 'different' }) })), { code: 'RESUME_INCOMPATIBLE' });
  const db = new DatabaseSync(join(root,'runs',id,'run.sqlite'));
  const saved = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='config'").get().value); saved.binding='drift';
  db.prepare("UPDATE meta SET value=? WHERE key='config'").run(JSON.stringify(saved)); db.close();
  await assert.rejects(() => restart(id), { code: 'RESUME_INCOMPATIBLE' });
});
test('HTTP session writer survives process death without deleting a stale lock file', async () => {
  const id = await killAt('record_committed', ['/set-session','/read-http-session'], source({ session_ref: 'crash-session' }));
  const events = await restart(id); assert.equal(events.at(-1).data.status,'success');
  assert.equal(events.find(e=>e.type==='record_committed').data.payload.title,'cookie:yes');
});

test('crash window after page commit and before output acknowledgement recovers without a new attempt', async () => {
  const original=RunStore.prototype.appendEvent; let id;
  RunStore.prototype.appendEvent=async function(event){
    if(event.type==='record_committed')throw new CollectorError('STORAGE_ERROR','test','Injected interruption before acknowledgement');
    return original.call(this,event);
  };
  try {
    await assert.rejects(async()=>{for await(const e of collect(request(['/ok']),{source:source(),data_dir:root}))id??=e.run_id;},{code:'STORAGE_ERROR'});
  } finally {RunStore.prototype.appendEvent=original;}
  const hits=site.hits.length,events=await restart(id);
  assert.equal(events.at(-1).data.status,'success');assert.equal(events.at(-1).data.counts.attempts,1);
  assert.equal(events.filter(e=>e.type==='record_committed').length,1);assert.equal(events.filter(e=>e.type==='page_result').length,1);
  assert.equal(site.hits.length,hits);
});

test('snapshot failure cannot publish a successful terminal event', async () => {
  const original=RunStore.prototype.snapshot, events=[];
  RunStore.prototype.snapshot=async function(name,value){
    if(name==='state.json'&&value.status==='success')throw new CollectorError('STORAGE_ERROR','test','Injected snapshot failure');
    return original.call(this,name,value);
  };
  try { await assert.rejects(async()=>{for await(const e of collect(request(['/ok']),{source:source(),data_dir:root}))events.push(e);},{code:'STORAGE_ERROR'}); }
  finally {RunStore.prototype.snapshot=original;}
  assert.ok(!events.some(e=>e.type==='run_finished'));
  assert.equal((await restart(events[0].run_id)).at(-1).data.status,'success');
});

test('per-origin pacing survives pause and resume across fresh backend instances', async () => {
  const config=source({respect_robots_txt:false,limits:{min_interval_ms:200,http_timeout_ms:1000}});
  const start=site.hits.length,before=await pausedRun(['/ok','/query?id=pace-resume'],config);
  await restart(before[0].run_id);
  const hits=site.hits.slice(start);assert.equal(hits.length,2);assert.ok(hits[1].time-hits[0].time>=180);
});
test('transient retry backoff survives a crash between attempts', async () => {
  const path='/retry-once?id='+crypto.randomUUID();
  const config=source({respect_robots_txt:false,limits:{min_interval_ms:0,retry_transient_errors:true,retry_base_ms:1500,max_retry_delay_ms:1500}});
  const id=await killAt('attempt_result',[path],config),events=await restart(id);
  assert.equal(events.at(-1).data.status,'success');assert.equal(events.at(-1).data.counts.attempts,2);
  const hits=site.hits.filter(h=>h.url===path);assert.equal(hits.length,2);assert.ok(hits[1].time-hits[0].time>=1450);
});
