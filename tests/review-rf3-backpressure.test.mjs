import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BasicCrawler } from '@crawlee/basic';
import { collect, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { Channel } from '../dist/core/channel.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';
import { discoveryFixture, discoverySource } from './discovery-fixture.mjs';

function journal(dir) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json)); }
  finally { db.close(); }
}

// Reproduce the scheduler's timeout without sleeping through its extra 30 s.
// Its promise rejects, but the actual handler is still waiting in Channel.put.
// Keep the real scheduler, budget, SQLite transactions and iterator cleanup.
function stall(t, seq, stop) {
  const blocked = Promise.withResolvers(), returned = Promise.withResolvers();
  const { run, destroy } = BasicCrawler.prototype;
  const { put } = Channel.prototype, { check } = TimeBudget.prototype;
  const probe = { returned: returned.promise, order: [] };
  let budget;
  t.mock.method(TimeBudget.prototype, 'check', function () {
    budget = this;
    return check.call(this);
  });
  t.mock.method(Channel.prototype, 'put', function (event, receipt) {
    const pending = put.call(this, event, receipt);
    if (event.seq === seq) {
      probe.receipt = receipt;
      probe.event = event;
      blocked.resolve();
    }
    return pending;
  });
  t.mock.method(BasicCrawler.prototype, 'runRequestHandler', function (ctx) {
    const finished = () => probe.order.push('handler');
    const work = this.requestHandler(ctx);
    void work.then(finished, finished);
    return Promise.race([work, blocked.promise.then(() => {
      stop(budget);
      throw new Error('Request handler timed out.');
    })]);
  });
  t.mock.method(BasicCrawler.prototype, 'run', async function (...args) {
    try { return await run.apply(this, args); }
    finally { setImmediate(returned.resolve); }
  });
  t.mock.method(BasicCrawler.prototype, 'destroy', function (...args) {
    probe.order.push('destroy');
    return destroy.apply(this, args);
  });
  return probe;
}

async function scenario(t, seq, action, failed = false) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-slow-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 30000 } });
  config.extraction.item_selector = 'article';
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + (failed ? '/status/404' : '/items')] };
  const pause = new AbortController(), cancel = new AbortController(), seen = [];
  const probe = stall(t, seq, budget => {
    if (action.startsWith('pause')) pause.abort();
    else if (action === 'cancel') cancel.abort();
    else budget.expire();
  });
  if (action === 'write error') {
    const { appendEvent } = RunStore.prototype;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if (event.type === 'page_result') throw new CollectorError('STORAGE_ERROR', 'storage', 'Late write failed.');
      return appendEvent.call(this, event, ...args);
    });
  }
  const stream = collect(request, { source: config, data_dir, pause_signal: pause.signal, signal: cancel.signal });
  const early = action.endsWith('return');
  for await (const event of stream) {
    seen.push(event);
    if (event.seq !== seq - 1) continue;
    await probe.returned;
    assert.equal(probe.receipt.committed, true);
    assert.equal(probe.receipt.accepted, false);
    if (action === 'pause then cancel') cancel.abort();
    if (early) break;
    if (action === 'write error') {
      await assert.rejects(async () => {
        for await (const next of stream) seen.push(next);
      }, { code: 'STORAGE_ERROR' });
      break;
    }
  }
  t.mock.restoreAll();
  assert.deepEqual(probe.order, ['handler', 'destroy']);
  assert.equal(probe.receipt.accepted, !early);
  const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
  const log = journal(dir), state = await readRun(id, { data_dir });
  assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
  assert.deepEqual(log[seq - 1], probe.event);
  assert.deepEqual(early ? log.slice(0, seen.length) : log, seen);
  assert.deepEqual((await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse), log);
  assert.equal(state.seq, log.length);
  const report = await exportRun(id, { data_dir, format: 'json' });
  assert.equal(report.records, failed || seq === 2 ? 0 : 2);
  assert.equal(report.snapshot_seq, state.seq);
  assert.equal(site.hits.length, Number(seq !== 2));
  if (action === 'write error') {
    assert.equal(state.lifecycle_state, 'running');
    assert.equal(log.at(-1).type, 'record_committed');
    assert.ok(!log.some(e => e.type === 'warning'));
  } else {
    assert.deepEqual(log.at(-1).data, state);
    if (action.startsWith('timeout')) {
      assert.equal(state.stop_reason, 'run_timeout');
      assert.equal(state.status, failed || seq === 2 ? 'failed' : 'partial');
      assert.equal(state.errors.BUDGET_EXCEEDED, 1);
      assert.equal(log.filter(e => e.type === 'page_result').length, 1);
    } else if (action === 'cancel' || action === 'pause then cancel') assert.equal(state.status, 'cancelled');
    else assert.equal(state.lifecycle_state, 'paused');
  }
  if (state.resumable) {
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest[0].seq, state.seq + 1);
    assert.equal(rest.at(-1).type, 'run_finished');
    const all = journal(dir);
    assert.deepEqual(all, [...log, ...rest]);
    assert.equal(all.filter(e => e.type === 'record_committed').length, failed ? 0 : 2);
    assert.equal(all.filter(e => e.type === 'page_result').length, 1);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, failed ? 0 : 2);
    assert.equal(site.hits.length, 1);
  }
}

for (const action of ['timeout', 'pause', 'cancel']) {
  for (const seq of [2, 3, 4, 5, 6]) {
    test('RF3 pending event ' + seq + ' at scheduler timeout with ' + action, { timeout: 20000 },
      t => scenario(t, seq, action));
  }
  test('RF3 pending failed page at scheduler timeout with ' + action, { timeout: 20000 },
    t => scenario(t, 4, action, true));
}
for (const action of ['timeout return', 'pause return', 'pause then cancel', 'write error']) {
  for (const seq of [4, 5]) test('RF3 pending record ' + seq + ' with ' + action, { timeout: 20000 },
    t => scenario(t, seq, action));
}

for (const action of ['timeout', 'pause', 'cancel']) {
  test('RF3 discovery while stopping after attempt_result with ' + action, { timeout: 20000 }, async t => {
    const site = await discoveryFixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-next-'));
    t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
    const config = discoverySource({ respect_robots_txt: false, discovery: { next_selector: '.next' } });
    const request = { schema_version: '4', source_id: 'discovery', seed_urls: [site.base + '/pages'] };
    const pause = new AbortController(), cancel = new AbortController(), seen = [];
    const probe = stall(t, 3, budget => {
      if (action === 'pause') pause.abort();
      else if (action === 'cancel') cancel.abort();
      else budget.expire();
    });
    const adds = t.mock.method(BasicCrawler.prototype, 'addRequests');
    for await (const event of collect(request, { source: config, data_dir, pause_signal: pause.signal, signal: cancel.signal })) {
      seen.push(event);
      if (event.seq === 2) await probe.returned;
    }
    assert.equal(adds.mock.callCount(), 1); // Only the initial seed.
    t.mock.restoreAll();
    const id = seen[0].run_id, state = await readRun(id, { data_dir });
    assert.deepEqual(journal(join(data_dir, 'runs', id)), seen);
    assert.deepEqual(seen.at(-1).data, state);
    assert.equal(state.stop_reason, { timeout: 'run_timeout', pause: 'caller_paused', cancel: 'caller_cancelled' }[action]);
    assert.equal(state.counts.pending_pages, 1);
    assert.equal(state.discovery.enqueued, 1);
    assert.deepEqual(site.hits, ['/pages']);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    if (action === 'pause') {
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      assert.equal(rest.at(-1).data.status, 'success');
      assert.deepEqual(site.hits, ['/pages', '/pages?page=2', '/pages?page=3']);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 3);
    }
  });
}

test('RF3 a second writer cannot replace an unread event', async () => {
  const channel = new Channel(), first = { accepted: false }, second = { accepted: false };
  const waiting = channel.put('first', first);
  const overlap = channel.put('second', second);
  const read = await channel.next();
  assert.deepEqual(read, { value: 'first', done: false });
  await waiting;
  await assert.rejects(overlap, { code: 'INTERNAL_ERROR', stage: 'output' });
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  channel.finish();
  assert.equal((await channel.next()).done, true);
});
