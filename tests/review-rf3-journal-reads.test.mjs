import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const proto = RunStore.prototype;
const { appendEvent, inspect, reopen } = proto;

async function setup(t, point) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-journal-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: point === 'robots', limits: {
    min_interval_ms: 0, run_timeout_ms: 60000, retry_transient_errors: true, retry_base_ms: 1,
  } });
  const path = point === 'redirect' ? '/redirect' : '/ok';
  const start = extra => collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] },
    { source: config, data_dir, ...extra });
  const urls = () => site.hits.map(h => h.url);
  const dir = id => join(data_dir, 'runs', id);
  async function verify(id, events) {
    const state = await readRun(id, { data_dir });
    const log = (await readFile(join(dir(id), 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const db = new DatabaseSync(join(dir(id), 'run.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT json FROM events ORDER BY seq').all().map(r => JSON.parse(r.json)), log);
    } finally { db.close(); }
    assert.deepEqual(log, events);
    assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
    assert.equal(state.seq, events.length);
    assert.equal(state.counts.network_requests, urls().length);
    assert.equal(state.counts.attempts, events.filter(e => e.type === 'attempt_started').length);
    const output = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(output.snapshot_seq, state.seq);
    assert.equal(output.records, state.counts.records);
    return state;
  }
  return { start, site, urls, verify, dir, data_dir };
}

const ending = ['lifecycle', 'summary seq', 'summary jobs', 'ending seq', 'ending elapsed'];
const points = ['startup', 'pace', 'robots', 'redirect', ...ending, 'resume'];
for (const point of points) for (const fault of ['sqlite', 'retryable', 'storage']) {
  test('RF3 journal read ' + point + ' / ' + fault, async t => {
    const { start, urls, verify, data_dir } = await setup(t, point);
    const resuming = point === 'resume';
    const events = resuming ? await Array.fromAsync(start({ pause_signal: AbortSignal.abort() })) : [];
    const committed = ending.includes(point);
    const inFlight = ['pace', 'robots', 'redirect'].includes(point);
    const preceding = point === 'robots' ? ['/robots.txt'] : point === 'redirect' ? ['/redirect'] : [];
    let phase, fired = false;
    t.mock.method(proto, 'appendEvent', async function (event, ...args) {
      const result = await appendEvent.call(this, event, ...args);
      phase = event.type;
      return result;
    });
    t.mock.method(proto, 'reopen', async function (...args) {
      const result = await reopen.apply(this, args);
      phase = 'reopened';
      return result;
    });
    // The completion decision samples the sequence and elapsed time again
    // after inspect() returns. These reads have no enclosing summary check.
    t.mock.method(proto, 'inspect', function (...args) {
      const result = inspect.apply(this, args);
      if (phase === 'page_result') phase = 'inspected';
      return result;
    });
    // One failure at a specific query. Leave all later reads available so
    // a misclassified fault could actually produce a retry or a false ending.
    const invalid = new DatabaseSync(':memory:');
    t.after(() => invalid.close());
    function fail() {
      fired = true;
      if (fault === 'sqlite') invalid.prepare('SELECT * FROM missing_journal');
      if (fault === 'retryable') throw new CollectorError('HTTP_ERROR', 'test', 'Unexpected read error.', true);
      throw new CollectorError('STORAGE_ERROR', 'checkpoint', 'Read failed.');
    }
    const { get } = StatementSync.prototype;
    t.mock.method(StatementSync.prototype, 'get', function (...args) {
      const key = args[0];
      if (!fired && (
        (point === 'startup' && phase === 'run_started' && key === 'elapsed_ms') ||
        (inFlight && typeof key === 'string' && key.startsWith('pace:') && urls().length === preceding.length) ||
        (point === 'lifecycle' && phase === 'page_result' && key === 'lifecycle') ||
        (point === 'summary seq' && phase === 'page_result' && this.sourceSQL.includes('MAX(seq)')) ||
        (point === 'ending seq' && phase === 'inspected' && this.sourceSQL.includes('MAX(seq)')) ||
        (point === 'ending elapsed' && phase === 'inspected' && key === 'elapsed_ms') ||
        (resuming && phase === 'reopened' && key === 'not_before')
      )) fail();
      return get.apply(this, args);
    });
    const { prepare } = DatabaseSync.prototype;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
      if (!fired && point === 'summary jobs' && phase === 'page_result' && /FROM jobs ORDER BY position/.test(sql)) fail();
      return prepare.call(this, sql, ...args);
    });
    await assert.rejects(async () => {
      const run = resuming ? resume(events[0].run_id, { data_dir }) : start();
      for await (const e of run) events.push(e);
    }, fault === 'storage' ? { ...storage, stage: 'checkpoint' } : storage);
    t.mock.restoreAll();
    assert.equal(fired, true);
    const id = events[0].run_id, state = await verify(id, events);
    assert.equal(state.lifecycle_state, resuming ? 'paused' : 'running');
    assert.equal(state.counts.attempts, Number(committed || inFlight));
    assert.equal(state.counts.records, Number(committed));
    assert.equal(state.counts.pending_pages, Number(!committed));
    assert.equal(events.at(-1).type, resuming ? 'run_paused' : committed ? 'page_result' : inFlight ? 'attempt_started' : 'run_started');
    assert.deepEqual(urls(), committed ? ['/ok'] : preceding);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    const final = await verify(id, [...events, ...rest]);
    assert.equal(final.status, 'success');
    assert.equal(final.counts.records, 1);
    assert.deepEqual(urls(), [...preceding, ...preceding, '/ok']);
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'RESUME_INCOMPATIBLE' });
  });
}

// Only a missing pace entry means that this origin has no saved timestamp.
for (const value of [null, false, '0', {}, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, 0]) {
  test('RF3 saved pacing timestamp ' + JSON.stringify(value), async t => {
    const { start, site, dir, urls, verify, data_dir } = await setup(t);
    const events = await Array.fromAsync(start({ pause_signal: AbortSignal.abort() }));
    const id = events[0].run_id;
    function set(timestamp) {
      const db = new DatabaseSync(join(dir(id), 'run.sqlite'));
      try { db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('pace:' + site.base, JSON.stringify(timestamp)); }
      finally { db.close(); }
    }
    set(value);
    if (value !== 0) {
      await assert.rejects(async () => {
        for await (const e of resume(id, { data_dir })) events.push(e);
      }, storage);
      assert.deepEqual(urls(), []);
      assert.equal(events.at(-1).type, 'attempt_started');
      set(0);
    }
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal((await verify(id, [...events, ...rest])).status, 'success');
    assert.deepEqual(urls(), ['/ok']);
  });
}
