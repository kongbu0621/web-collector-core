import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { BasicCrawler } from '@crawlee/basic';
import { collect, resume, readRun, exportRun } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { ResourceScope } from '../dist/core/resource-scope.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function drain(stream, events = []) {
  for await (const event of stream) events.push(event);
  return events;
}

for (const mode of ['sync', 'throw', 'reject', 'return']) {
  test('RF0 G04 reentrant release shares completion: ' + mode, async () => {
    const scope = new ResourceScope(), failure = new Error('fixture'), calls = [];
    let again;
    const handle = scope.defer('first', () => {
      calls.push('first');
      again = handle.release();
      if (mode === 'throw') throw failure;
      if (mode === 'reject') return Promise.reject(failure);
      if (mode === 'return') return again;
    });
    scope.defer('last', () => { calls.push('last'); });
    const first = handle.release(), closing = scope.close();
    assert.ok(first === again, 'reentrant release must share the initial promise');
    assert.ok(closing === scope.close());
    const guard = new AbortController();
    try {
      const completed = Promise.all([closing, first, again]);
      const timeout = delay(1000, null, { signal: guard.signal });
      const result = await Promise.race([completed, timeout]);
      assert.ok(result, 'release cannot wait for its own completion');
      assert.deepEqual(result[0], ['throw', 'reject'].includes(mode) ? [{ resource: 'first', error: failure }] : []);
    } finally { guard.abort(); }
    assert.deepEqual(calls, ['first', 'last']);
    assert.ok(first === handle.release());
  });
}

// RF0 S10–S12 / G01. The real interval fails while a resource is closing.
// The final elapsed-time write succeeds, so it cannot stand in for the lost tick.
for (const entry of ['collect', 'resume']) for (const stop of ['none', 'pause', 'cancel']) {
  for (const fault of ['scheduler', 'backend', 'finish']) {
    test(`RF0 D01 budget write during cleanup: ${entry} / ${stop} / ${fault}`, async t => {
      const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf0-budget-'));
      t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
      const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 10000 } });
      config.extraction.item_selector = 'article';
      const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/items'] };
      const options = { data_dir, source: config };
      const previous = entry === 'resume'
        ? (await drain(collect(request, { ...options, pause_signal: AbortSignal.abort() }))).at(-1)
        : undefined;
      if (previous) assert.equal(previous.type, 'run_paused');
      const pause = new AbortController(), cancel = new AbortController();
      const run = { ...options, pause_signal: pause.signal, signal: cancel.signal };
      const tick = Promise.withResolvers(), seen = [], calls = [];
      const write = RunStore.prototype.setElapsed, finish = TimeBudget.prototype.finish;
      let closing = false, failed = false;
      t.mock.method(RunStore.prototype, 'setElapsed', function (value) {
        if (closing && !failed) {
          failed = true;
          calls.push('tick');
          tick.resolve();
          throw new CollectorError('STORAGE_ERROR', 'budget-write', 'Fixture elapsed write failed.');
        }
        return write.call(this, value);
      });
      const target = fault === 'scheduler' ? BasicCrawler.prototype : ImpitBackend.prototype;
      const key = fault === 'scheduler' ? 'destroy' : 'close', close = target[key];
      t.mock.method(target, key, async function (...args) {
        await close.apply(this, args);
        if (closing) return;
        closing = true;
        if (stop === 'pause') pause.abort();
        if (stop === 'cancel') cancel.abort();
        await Promise.race([tick.promise, delay(3000, undefined, { ref: false })]);
        if (fault !== 'finish') {
          calls.push(fault);
          throw new Error('private cleanup detail');
        }
      });
      t.mock.method(TimeBudget.prototype, 'finish', function () {
        finish.call(this);
        calls.push('finish');
        if (fault === 'finish') throw new Error('private cleanup detail');
      });
      await assert.rejects(drain(previous ? resume(previous.run_id, run) : collect(request, run), seen), error => {
        assert.deepEqual(calls, fault === 'finish' ? ['tick', 'finish'] : ['tick', fault, 'finish']);
        assert.equal(error.code, 'STORAGE_ERROR');
        assert.equal(error.stage, 'budget-write');
        assert.deepEqual(error.cause.errors.map(e => e.code), ['STORAGE_ERROR', 'INTERNAL_ERROR']);
        assert.doesNotMatch(JSON.stringify(error.cause.errors), /private cleanup detail/);
        return true;
      });
      t.mock.restoreAll();
      assert.equal(seen.at(-1).type, 'page_result');
      const id = seen[0].run_id, hits = site.hits.length, state = await readRun(id, { data_dir });
      assert.equal(state.seq, seen.at(-1).seq);
      assert.equal(state.lifecycle_state, 'running');
      assert.equal(state.resumable, true);
      assert.equal(state.counts.records, 2);
      const rest = await drain(resume(id, { data_dir }));
      assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'run_finished']);
      assert.equal(rest.at(-1).data.status, 'success');
      assert.equal(rest.at(-1).data.counts.attempts, 1);
      assert.equal(site.hits.length, hits);
      const report = await exportRun(id, { data_dir, format: 'json' });
      const records = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
      assert.deepEqual(records.map(r => r.payload.title), ['First', 'Second']);
      const log = (await readFile(join(data_dir, 'runs', id, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
      assert.deepEqual(log.filter(e => e.type === 'record_committed').map(e => e.data.record_key), records.map(r => r.record_key));
      assert.deepEqual(log.filter(e => e.type === 'run_finished' || e.type === 'run_paused').map(e => e.type),
        previous ? ['run_paused', 'run_finished'] : ['run_finished']);
    });
  }
}
