import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as sdk from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const { collect, collectMany, CollectorError, exportRun, readRun, resume } = sdk;
const proto = RunStore.prototype;
const { appendEvent, pending } = proto;
const storage = { code: 'STORAGE_ERROR' };

async function setup(t) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-admit-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  function job(source_id, paths, limits = {}) {
    const config = source({ source_id, respect_robots_txt: false, limits: {
      min_interval_ms: 0, run_timeout_ms: 60000, retry_transient_errors: true, retry_base_ms: 1, ...limits,
    } });
    const request = { schema_version: '4', source_id, seed_urls: paths.map(path => site.base + path) };
    return { source: config, request };
  }
  async function verify(id) {
    const state = await readRun(id, { data_dir });
    const root = join(data_dir, 'runs', id);
    const log = (await readFile(join(root, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const db = new DatabaseSync(join(root, 'run.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT json FROM events ORDER BY seq').all().map(r => JSON.parse(r.json)), log);
    } finally { db.close(); }
    assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
    assert.equal(state.seq, log.length);
    assert.equal(state.counts.attempts, log.filter(e => e.type === 'attempt_started').length);
    const output = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(output.records, state.counts.records);
    assert.equal(output.snapshot_seq, state.seq);
    return { state, log };
  }
  return { site, data_dir, job, verify };
}

// The initial pending scan also reads each job. Distinguish those queries
// from the scheduler handoff and the subsequent retry decision.
for (const point of ['index', 'scan', 'handoff', 'second page', 'retry']) for (const fault of ['storage', 'sqlite', 'typed']) {
  test('RF3 attempt read failure ' + point + ' / ' + fault, async t => {
    const { site, data_dir, job, verify } = await setup(t);
    const retry = point === 'retry', second = point === 'second page';
    const input = job('fixture', retry ? ['/retry-once'] : second ? ['/ok', '/query?id=b'] : ['/ok']);
    const error = fault === 'storage' ? new CollectorError('STORAGE_ERROR', 'checkpoint', 'Read failed.')
      : new CollectorError('HTTP_ERROR', 'test', 'Unexpected read error.', true);
    let scanning = false, ready = false, fired = false;
    t.mock.method(proto, 'pending', function (...args) {
      scanning = true;
      try { return pending.apply(this, args); }
      finally { scanning = false; if (point === 'handoff') ready = true; }
    });
    t.mock.method(proto, 'appendEvent', async function (event, ...args) {
      const result = await appendEvent.call(this, event, ...args);
      if ((second && event.type === 'page_result') || (retry && event.type === 'attempt_result')) ready = true;
      return result;
    });
    const { prepare } = DatabaseSync.prototype;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
      const target = point === 'index' ? scanning && /SELECT id FROM jobs WHERE status=/i.test(sql)
        : (point === 'scan' ? scanning : ready && !scanning) && /SELECT \* FROM jobs WHERE id=\?/i.test(sql);
      if (target && !fired) {
        fired = true;
        if (fault === 'sqlite') return prepare.call(this, 'SELECT * FROM missing_jobs_table');
        throw error;
      }
      return prepare.call(this, sql, ...args);
    });
    const seen = [];
    await assert.rejects(async () => {
      for await (const event of collect(input.request, { data_dir, source: input.source })) seen.push(event);
    }, fault === 'storage' ? { ...storage, stage: 'checkpoint' } : storage);
    t.mock.restoreAll();
    assert.equal(fired, true);
    const id = seen[0].run_id, { state, log } = await verify(id);
    assert.deepEqual(log, seen);
    assert.equal(state.lifecycle_state, 'running');
    assert.equal(state.counts.records, Number(second));
    assert.equal(state.counts.attempts, Number(second || retry));
    assert.equal(state.counts.pending_pages, 1);
    assert.equal(site.hits.length, state.counts.attempts);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest[0].seq, state.seq + 1);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.deepEqual((await verify(id)).log, [...seen, ...rest]);
    assert.deepEqual(site.hits.map(h => h.url), retry ? ['/retry-once', '/retry-once'] : second ? ['/ok', '/query?id=b'] : ['/ok']);
  });
}

// Hold the peer at a real journal boundary until the first run has
// published its 429. No synthetic attempt result or deadline is supplied.
async function overlap(t, cut, retry, fault) {
  const ctx = await setup(t);
  const waiting = Promise.withResolvers(), cooling = Promise.withResolvers();
  const { deferUntil } = proto;
  const writes = [], events = [];
  const n = retry ? 2 : 1;
  let peer, receipt, until;
  t.mock.method(proto, 'appendEvent', async function (event, progress, ...args) {
    if (event.type === 'run_started' && event.data.source_id === 'peer') peer = event.run_id;
    if (event.type === 'attempt_started' && event.run_id !== peer) await waiting.promise;
    const target = event.run_id === peer && (cut === 'queued' ? event.type === 'run_started'
      : event.type === 'attempt_started' && event.data.attempt_count === n);
    if (target && cut === 'committed') {
      await appendEvent.call(this, event, progress, ...args);
      assert.equal(progress.committed, true);
    }
    if (target) {
      receipt = progress;
      waiting.resolve();
      await cooling.promise;
      if (cut === 'committed') return;
    }
    const result = await appendEvent.call(this, event, progress, ...args);
    if (event.type === 'run_paused' && event.run_id !== peer) {
      until = event.data.not_before;
      cooling.resolve();
    }
    return result;
  });
  t.mock.method(proto, 'deferUntil', function (deadline) {
    if (this.run_id === peer) {
      writes.push(deadline);
      if (fault && (writes.length === 1 || fault === 'persistent')) {
        if (fault === 'committed') deferUntil.call(this, deadline);
        if (fault === 'typed') throw new CollectorError('HTTP_ERROR', 'test', 'Unexpected write error.', true);
        throw new CollectorError('STORAGE_ERROR', writes.length === 1 ? 'first' : 'second', 'Write failed.');
      }
    }
    return deferUntil.call(this, deadline);
  });
  const jobs = [ctx.job('limited', ['/status/429']), ctx.job('peer', [retry ? '/retry-once' : '/ok'],
    { max_attempts_per_request: n, max_total_attempts: n })];
  const options = { data_dir: ctx.data_dir, signal: t.signal,
    limits: { concurrency: 2, per_origin_concurrency: 2, max_total_attempts: n + 1 } };
  const drain = async () => {
    for await (const row of collectMany(jobs, options)) events.push(row);
  };
  if (fault) await assert.rejects(drain(), fault === 'typed' ? storage : { ...storage, stage: 'first' });
  else await drain();
  t.mock.restoreAll();
  assert.ok(until);
  const { state, log } = await ctx.verify(peer);
  assert.deepEqual(ctx.site.hits.map(h => h.url), retry ? ['/retry-once', '/status/429'] : ['/status/429']);
  assert.equal(state.counts.network_requests, n - 1);
  assert.equal(state.counts.attempts, n - 1 + Number(cut === 'committed'));
  assert.equal(state.counts.pending_pages, 1);
  assert.equal(state.not_before, fault === 'persistent' ? null : until);
  assert.equal(state.lifecycle_state, fault ? 'running' : 'paused');
  assert.equal(state.stop_reason, fault ? 'running' : 'rate_limited');
  assert.ok(writes.every(ms => ms === Date.parse(until)));
  if (cut === 'writer') {
    assert.equal(receipt.committed, false);
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.derived, 0);
  }
  if (!fault) assert.deepEqual(events.filter(e => e.source_id === 'peer').map(e => e.event), log);
  return { ...ctx, peer, until, writes };
}

for (const cut of ['queued', 'writer', 'committed']) for (const retry of [false, true]) {
  if (retry && cut === 'queued') continue;
  test('RF3 shared cooldown ' + cut + ' retry=' + retry, { timeout: 30000 }, async t => {
    const { site, data_dir, verify, peer, until } = await overlap(t, cut, retry);
    const early = await Array.fromAsync(resume(peer, { data_dir }));
    assert.deepEqual(early.map(e => e.type), ['run_paused']);
    assert.equal(early[0].data.not_before, until);
    const count = site.hits.length;
    t.mock.method(Date, 'now', () => Date.parse(until));
    const rest = await Array.fromAsync(resume(peer, { data_dir }));
    const { state } = await verify(peer);
    assert.equal(rest[0].seq, early[0].seq + 1);
    assert.deepEqual(rest.at(-1).data, state);
    const charged = cut === 'committed';
    assert.equal(state.stop_reason, charged ? 'page_budget' : 'queue_exhausted');
    assert.equal(state.counts.records, Number(!charged));
    assert.equal(site.hits.length - count, Number(!charged));
  });
}

for (const cut of ['queued', 'writer']) for (const fault of ['rollback', 'committed', 'persistent', 'typed']) {
  test('RF3 shared cooldown write error ' + cut + ' / ' + fault, { timeout: 30000 }, async t => {
    const { site, data_dir, verify, peer, until, writes } = await overlap(t, cut, false, fault);
    assert.equal(writes.length, fault === 'committed' ? 1 : 2);
    if (fault !== 'persistent') {
      const early = await Array.fromAsync(resume(peer, { data_dir }));
      assert.deepEqual(early.map(e => e.type), ['run_paused']);
      assert.equal(early[0].data.not_before, until);
    }
    assert.equal(site.hits.length, 1);
    t.mock.method(Date, 'now', () => Date.parse(until));
    const rest = await Array.fromAsync(resume(peer, { data_dir }));
    assert.equal(rest.at(-1).data.status, 'success');
    assert.equal((await verify(peer)).state.counts.records, 1);
    assert.deepEqual(site.hits.map(h => h.url), ['/status/429', '/ok']);
  });
}
