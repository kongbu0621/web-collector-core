import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { collect, collectMany, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { Channel } from '../dist/core/channel.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const root = await mkdtemp(join(tmpdir(), 'rf1-return-'));
const original = join(root, 'original');
let site, id, first;
const request = paths => ({ schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) });
const events = async (dir, run) => (await readFile(join(dir, 'runs', run, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);

after(async () => { await site?.close(); await rm(root, { recursive: true, force: true }); });
before(async () => {
  site = await fixture();
  const config = source({ respect_robots_txt: false }), pause = new AbortController();
  config.extraction.item_selector = 'article';
  // P1 persists two records. Closing at attempt_result lets P2 confirm just
  // one, leaving both a record and a page to acknowledge on resume.
  for await (const event of collect(request(['/items', '/items?other']), {
    data_dir: original, source: config, pause_signal: pause.signal,
  })) {
    id = event.run_id;
    if (event.type === 'attempt_result') { pause.abort(); break; }
  }
  first = await readRun(id, { data_dir: original });
  assert.equal(first.lifecycle_state, 'paused');
  assert.equal(first.counts.records, 2);
  assert.equal(first.counts.pending_pages, 1);
  assert.deepEqual((await events(original, id)).slice(-3).map(e => e.type), ['attempt_result', 'record_committed', 'run_paused']);
});

async function copy() {
  const dir = await mkdtemp(join(root, 'copy-'));
  await cp(original, dir, { recursive: true });
  return dir;
}

async function ending(data_dir, run, state, records) {
  const summary = await readRun(run, { data_dir });
  assert.equal(summary.lifecycle_state, state);
  assert.equal(summary.resumable, state === 'paused');
  const log = await events(data_dir, run);
  assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
  assert.equal(log.at(-1).type, state === 'paused' ? 'run_paused' : 'run_finished');
  assert.deepEqual(log.at(-1).data, summary);
  assert.deepEqual(JSON.parse(await readFile(join(data_dir, 'runs', run, 'state.json'), 'utf8')), summary);
  assert.equal((await exportRun(run, { data_dir, format: 'json' })).records, records);
  if (!summary.resumable) await assert.rejects(resume(run, { data_dir }).next(), { code: 'RESUME_INCOMPATIBLE' });
  return log;
}

function controls(action) {
  const pause = new AbortController(), cancel = new AbortController();
  return {
    signals: { pause_signal: pause.signal, signal: cancel.signal },
    stop() {
      if (['pause', 'both', 'drain'].includes(action)) pause.abort();
      if (['cancel', 'both', 'after'].includes(action)) cancel.abort();
    },
  };
}

const actions = ['break', 'pause', 'cancel', 'both', 'drain'];
const replay = ['run_resumed', 'record_committed', 'page_result'];
for (const cut of replay) for (const action of actions) {
  test(`RF1 resume at ${cut} with ${action} settles once before new work`, async () => {
    const data_dir = await copy(), { signals, stop } = controls(action);
    const hits = site.hits.length, seen = [];
    for await (const event of resume(id, { data_dir, ...signals })) {
      seen.push(event.type);
      if (event.type === cut) {
        stop();
        if (action !== 'drain') break;
      }
    }
    const paused = action === 'pause' || action === 'drain';
    const log = (await ending(data_dir, id, paused ? 'paused' : 'cancelled', 2)).slice(first.seq);
    assert.deepEqual(log.at(-1).data.counts, first.counts);
    // After the last replay receipt, setup may start the next budget
    // before the caller runs. Only unfinished replay is outside that clock.
    if (cut === 'page_result') assert.ok(log.at(-1).data.elapsed_ms >= first.elapsed_ms);
    else assert.equal(log.at(-1).data.elapsed_ms, first.elapsed_ms);
    assert.equal(log.at(-1).data.stop_reason, paused ? 'caller_paused' : 'caller_cancelled');
    const ack = cut === 'run_resumed' && action !== 'drain' ? 2 : 3;
    assert.deepEqual(log.slice(0, -1).map(e => e.type), replay.slice(0, ack));
    assert.deepEqual(seen, action === 'drain' ? [...replay, 'run_paused'] : replay.slice(0, replay.indexOf(cut) + 1));
    assert.equal(site.hits.length, hits);
    if (paused) {
      const next = await Array.fromAsync(resume(id, { data_dir }));
      assert.deepEqual(next.slice(1, next.findIndex(e => e.type === 'attempt_started')).map(e => e.type), replay.slice(ack));
      assert.equal(next.at(-1).data.status, 'success');
      assert.equal(site.hits.length, hits + 1);
      const full = await ending(data_dir, id, 'completed', 4);
      assert.equal(full.filter(e => e.type === 'record_committed').length, 4);
      assert.equal(full.filter(e => e.type === 'page_result').length, 2);
    }
  });
}

for (const action of [...actions, 'after']) {
  test(`RF1 batch ${action} with a committed warning awaiting delivery`, async () => {
    const data_dir = await mkdtemp(join(root, 'batch-')), { signals, stop } = controls(action);
    const job = { source: source({ respect_robots_txt: false }), request: request(['/ok', '/query?id=2']) };
    let run;
    for await (const { event } of collectMany([job], { data_dir, limits: { max_total_attempts: 1 }, ...signals })) {
      run = event.run_id;
      if (event.type !== (action === 'after' ? 'warning' : 'page_result')) continue;
      // Block consumption until SQLite records the next event. In the
      // control case even the ending transaction has already committed.
      const deadline = performance.now() + 5000;
      let state;
      while ((state = await readRun(run, { data_dir })).seq === event.seq) {
        assert.ok(performance.now() < deadline, 'next event did not commit');
        await delay(10);
      }
      assert.equal(state.seq, event.seq + 1);
      assert.equal(state.lifecycle_state, action === 'after' ? 'completed' : 'running');
      stop();
      if (action !== 'drain') break;
    }
    const log = await ending(data_dir, run, action === 'after' ? 'completed' : action === 'drain' ? 'paused' : 'cancelled', 1);
    assert.deepEqual(log.filter(e => e.type === 'warning').map(e => e.data.stage), ['batch']);
    assert.equal(log.at(-2).type, 'warning');
    assert.deepEqual(log.at(-1).data.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal(log.at(-1).data.stop_reason, action === 'after' ? 'max_total_attempts' :
      action === 'drain' ? 'caller_paused' : 'caller_cancelled');
  });
}

for (const cut of ['record_committed', 'run_paused']) {
  test(`RF1 returning during replay reports a failed ${cut} write`, async t => {
    const data_dir = await copy(), pause = new AbortController();
    const { appendEvent } = RunStore.prototype;
    const mock = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      if (event.type === cut) throw new Error('interrupted write');
      return appendEvent.call(this, event, ...args);
    });
    const reader = resume(id, { data_dir, pause_signal: pause.signal });
    assert.equal((await reader.next()).value.type, 'run_resumed');
    pause.abort();
    await assert.rejects(reader.return(), { code: 'STORAGE_ERROR' });
    mock.mock.restore();
    assert.equal((await readRun(id, { data_dir })).lifecycle_state, 'running');
    assert.equal((await Array.fromAsync(resume(id, { data_dir }))).at(-1).data.status, 'success');
  });
}

for (const order of ['pause-timeout', 'timeout-pause', 'timeout-cancel', 'timeout-write-error']) {
  test(`RF1 ${order} while the first record awaits delivery`, async t => {
    const data_dir = await mkdtemp(join(root, 'slow-')), pause = new AbortController(), cancel = new AbortController();
    const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 1200 } });
    config.extraction.item_selector = 'article';
    const reader = collect(request(['/items']), { source: config, data_dir, pause_signal: pause.signal, signal: cancel.signal });
    const { appendEvent } = RunStore.prototype;
    if (order === 'timeout-write-error') {
      t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
        if (event.type === 'page_result') throw new Error('interrupted page log');
        return appendEvent.call(this, event, ...args);
      });
    }
    const hits = site.hits.length;
    let run;
    const consume = async () => {
      for await (const event of reader) {
        if (event.type !== 'attempt_result') continue;
        run = event.run_id;
        if (order === 'pause-timeout') pause.abort();
        await delay(1300);
        if (order === 'timeout-pause') pause.abort();
        if (order === 'timeout-cancel') cancel.abort();
        break;
      }
    };
    if (order === 'timeout-write-error') {
      await assert.rejects(consume(), { code: 'STORAGE_ERROR' });
      assert.equal((await readRun(run, { data_dir })).lifecycle_state, 'running');
      assert.equal((await events(data_dir, run)).at(-1).type, 'record_committed');
      assert.equal((await exportRun(run, { data_dir, format: 'json' })).records, 2);
    } else {
      await consume();
      const state = order === 'pause-timeout' ? 'paused' : order === 'timeout-cancel' ? 'cancelled' : 'completed';
      const log = await ending(data_dir, run, state, 2);
      const summary = log.at(-1).data;
      assert.equal(summary.elapsed_ms, 1200);
      if (state === 'completed') {
        assert.deepEqual(log.slice(-5).map(e => e.type), ['record_committed', 'record_committed', 'page_result', 'warning', 'run_finished']);
        assert.equal(summary.status, 'partial');
        assert.equal(summary.stop_reason, 'run_timeout');
        assert.deepEqual(summary.errors, { BUDGET_EXCEEDED: 1 });
      } else {
        assert.deepEqual(log.slice(-3, -1).map(e => e.type), ['attempt_result', 'record_committed']);
        assert.equal(summary.stop_reason, state === 'paused' ? 'caller_paused' : 'caller_cancelled');
      }
    }
    assert.equal(site.hits.length, hits + 1);
  });
}

test('RF1 a live reader still receives a replay delivery error during pause', async t => {
  const data_dir = await copy(), pause = new AbortController();
  const { put } = Channel.prototype;
  const fault = new CollectorError('INTERNAL_ERROR', 'output', 'Event consumer closed.');
  t.mock.method(Channel.prototype, 'put', async function (event, ...args) {
    if (event.type === 'record_committed') { pause.abort(); throw fault; }
    return put.call(this, event, ...args);
  });
  await assert.rejects(Array.fromAsync(resume(id, { data_dir, pause_signal: pause.signal })), error => error === fault);
  assert.equal((await readRun(id, { data_dir })).lifecycle_state, 'running');
});
