import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, eventSchema, exportRun, readRun, resume } from '../dist/index.js';
import { Channel } from '../dist/core/channel.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, previous = false, limits = {}) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-429-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const request = { schema_version: '4', source_id: 'fixture',
    seed_urls: [...(previous ? [site.base + '/ok'] : []), site.base + '/status/429'] };
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 30000, ...limits } });
  const pause = new AbortController(), cancel = new AbortController();
  const stream = collect(request, { source: config, data_dir, pause_signal: pause.signal, signal: cancel.signal });
  let budget;
  const { check } = TimeBudget.prototype;
  t.mock.method(TimeBudget.prototype, 'check', function () { budget = this; return check.call(this); });
  return { site, data_dir, stream, expire: () => budget.expire(), pause, cancel };
}

function journal(dir) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json)); }
  finally { db.close(); }
}

async function verify(id, data_dir, seen, records) {
  const dir = join(data_dir, 'runs', id), log = journal(dir);
  assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
  assert.deepEqual(log.slice(0, seen.length), seen);
  assert.deepEqual((await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse), log);
  const state = await readRun(id, { data_dir });
  assert.deepEqual(log.at(-1).data, state);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')), state);
  const report = await exportRun(id, { data_dir, format: 'json' });
  assert.equal(report.records, records);
  assert.equal(report.snapshot_seq, state.seq);
  return { log, state };
}

// Stop reading after attempt_started. The timer can expire while the
// committed 429 is being synced to JSONL or waiting at the SDK channel.
for (const previous of [false, true]) for (const cut of ['append', 'delivery']) {
  for (const action of ['deadline', 'late pause', 'late cancel', 'early pause', 'return']) {
    test(`RF3 unread 429 at ${cut} with ${action}, earlier page=${previous}`, { timeout: 20000 }, async t => {
      const { site, data_dir, stream, expire, pause, cancel } = await setup(t, previous);
      const blocked = Promise.withResolvers(), closed = Promise.withResolvers(), seen = [];
      const { close, put } = Channel.prototype, { append } = RunStore.prototype;
      t.mock.method(Channel.prototype, 'close', function () { close.call(this); closed.resolve(); });
      if (cut === 'append') {
        t.mock.method(RunStore.prototype, 'append', async function (file, event, receipt) {
          if (event.type === 'attempt_result' && event.data.error?.code === 'RATE_LIMITED') {
            blocked.resolve(receipt);
            await closed.promise;
          }
          return append.call(this, file, event, receipt);
        });
      } else {
        t.mock.method(Channel.prototype, 'put', function (event, receipt) {
          const pending = put.call(this, event, receipt);
          if (event.type === 'attempt_result' && event.data.error?.code === 'RATE_LIMITED') blocked.resolve(receipt);
          return pending;
        });
      }
      let fact, attempts = 0;
      for await (const e of stream) {
        seen.push(e);
        if (e.type !== 'attempt_started' || ++attempts !== 1 + Number(previous)) continue;
        fact = await blocked.promise;
        assert.equal(fact.committed, true);
        assert.equal(fact.derived, Number(cut === 'delivery'));
        if (action === 'early pause') pause.abort();
        if (action !== 'return') expire();
        if (action === 'late pause') pause.abort();
        if (action === 'late cancel') cancel.abort();
        break;
      }
      t.mock.restoreAll();
      assert.equal(fact.accepted, false);
      assert.equal(fact.derived, 1);
      const id = seen[0].run_id, count = Number(previous);
      const { log, state } = await verify(id, data_dir, seen, count);
      const limited = log[seen.length].data;
      assert.equal(limited.error.code, 'RATE_LIMITED');
      assert.equal(state.not_before, limited.not_before);
      assert.equal(state.counts.pending_pages, 1);
      const cancelled = action === 'return' || action === 'late cancel', timedOut = action === 'deadline' || action === 'late pause';
      assert.deepEqual(log.slice(seen.length).map(row => row.type), ['attempt_result', ...(timedOut ? ['warning'] : []),
        cancelled ? 'run_finished' : 'run_paused']);
      assert.deepEqual(state.errors, timedOut ? { BUDGET_EXCEEDED: 1 } : {});
      assert.equal(state.stop_reason, cancelled ? 'caller_cancelled' : timedOut ? 'rate_limited' : 'caller_paused');
      if (!cancelled) {
        const early = await Array.fromAsync(resume(id, { data_dir }));
        assert.deepEqual(early.map(e => e.type), ['run_paused']);
        assert.equal(early[0].data.not_before, state.not_before);
        if (timedOut) {
          t.mock.method(Date, 'now', () => Date.parse(state.not_before));
          const rest = await Array.fromAsync(resume(id, { data_dir }));
          assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'warning', 'run_finished']);
          assert.equal(rest.at(-1).data.stop_reason, 'run_timeout');
          await verify(id, data_dir, [...log, ...early, ...rest], count);
        }
      }
      assert.equal(site.hits.length, 1 + count);
    });
  }
}

// This ending is internally consistent with its budget, but a 429 still
// requires a pause or cancellation until an explicit run_resumed.
for (const warning of [false, true]) for (const cut of ['write', 'read']) {
  test(`RF3 rejects terminal 429 at ${cut}, warning=${warning}`, async t => {
    const { data_dir, stream, site, expire } = await setup(t, false, { max_total_attempts: 1 });
    const seen = [];
    const finished_at = new Date().toISOString();
    function finish(summary) {
      Object.assign(summary, { lifecycle_state: 'failed', status: 'failed', resumable: false, finished_at, coverage: 'capped',
        stop_reason: warning ? 'run_timeout' : 'max_total_attempts' });
    }
    let receipt, candidate;
    if (cut === 'write') {
      const { snapshot, appendEvent } = RunStore.prototype;
      t.mock.method(RunStore.prototype, 'snapshot', function (name, data) {
        const copy = structuredClone(data);
        finish(copy);
        return snapshot.call(this, name, copy);
      });
      t.mock.method(RunStore.prototype, 'appendEvent', function (event, fact, ...args) {
        if (event.type === 'run_paused') {
          event.type = 'run_finished';
          finish(event.data);
          candidate = event;
          receipt = fact;
        }
        return appendEvent.call(this, event, fact, ...args);
      });
    }
    async function drain() {
      for await (const e of stream) {
        seen.push(e);
        if (warning && e.type === 'attempt_result') expire();
      }
    }
    if (cut === 'write') await assert.rejects(drain(), { code: 'STORAGE_ERROR' });
    else await drain();
    t.mock.restoreAll();
    const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
    if (cut === 'write') {
      eventSchema.parse(candidate);
      assert.equal(receipt.committed, false);
      assert.equal(receipt.accepted, false);
      assert.equal(seen.at(-1).type, warning ? 'warning' : 'attempt_result');
      assert.deepEqual(journal(dir), seen);
      assert.equal((await readRun(id, { data_dir })).lifecycle_state, 'running');
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      assert.deepEqual(rest.map(e => e.type), ['run_paused']);
      assert.equal(rest[0].seq, seen.length + 1);
      await verify(id, data_dir, [...seen, ...rest], 0);
    } else {
      const end = seen.at(-1);
      assert.equal(end.type, 'run_paused');
      assert.equal(seen.at(-2).type, warning ? 'warning' : 'attempt_result');
      end.type = 'run_finished';
      finish(end.data);
      eventSchema.parse(end);
      const db = new DatabaseSync(join(dir, 'run.sqlite'));
      try {
        db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(end), end.seq);
        db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(end.data));
        db.exec("UPDATE meta SET value='0' WHERE key='paused_at'");
      } finally { db.close(); }
      await assert.rejects(readRun(id, { data_dir }), { code: 'STORAGE_ERROR' });
      await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    }
    assert.equal(site.hits.length, 1);
  });
}
