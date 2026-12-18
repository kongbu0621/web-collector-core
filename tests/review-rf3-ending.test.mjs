import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, path = '/ok') {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-ending-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const pause = new AbortController(), cancel = new AbortController(), seen = [];
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
  async function drain(stop) {
    for await (const e of collect(request, { data_dir, source: source({ respect_robots_txt: false }),
      pause_signal: pause.signal, signal: cancel.signal })) {
      seen.push(e);
      if (e.type === 'record_committed') {
        if (stop === 'pause') pause.abort();
        if (stop === 'cancel') cancel.abort();
      }
    }
  }
  return { site, data_dir, seen, drain };
}

const stateFile = async dir => JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
const events = async dir => (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
const ending = e => e.type === 'run_paused' || e.type === 'run_finished';

// "Both" mutates the input to the snapshot and event together. Comparing
// the two copies alone cannot validate a decision against the journal.
const cases = [
  ['both', 'run ID', s => { s.run_id = randomUUID(); }],
  ['both', 'sequence', s => { s.seq++; }],
  ['both', 'records', s => { s.counts.records++; }],
  ['both', 'network', s => { s.counts.network_requests++; }],
  ['both', 'discovery', s => { s.discovery.duplicates++; }],
  ['both', 'errors', s => { s.errors.HTTP_ERROR = 1; }],
  ['both', 'output', s => { s.output.events = 'wrong'; }],
  ['both', 'elapsed time', s => { s.elapsed_ms++; }],
  ['both', 'pause clock', s => { s.paused_ms++; }],
  ['both', 'cooldown', s => { s.not_before = new Date(Date.now() + 60000).toISOString(); }],
  ['both', 'decision', s => { s.stop_reason = 'page_failures'; }],
  ['both', 'coverage', s => { s.coverage = 'capped'; }],
  ['snapshot', 'file only', s => { s.counts.attempts++; }],
  ['after', 'aliased summary', s => { s.counts.network_requests++; }],
  ['event', 'event only', s => { s.counts.succeeded_pages++; }],
  ['metadata', 'lifecycle only', s => { s.counts.records++; }],
];

for (const stop of ['finish', 'pause', 'cancel']) for (const [cut, label, change] of cases) {
  test(`RF3 P4 rejects ${label} at ${stop}`, async t => {
    const { site, data_dir, seen, drain } = await setup(t);
    const proto = RunStore.prototype, { snapshot, appendEvent, put } = proto;
    let receipt, kind, changes = 0;
    const alter = data => { changes++; change(data); return data; };
    t.mock.method(proto, 'snapshot', async function (name, data) {
      if (cut === 'both') alter(data);
      await snapshot.call(this, name, cut === 'snapshot' ? alter(structuredClone(data)) : data);
      if (cut === 'after') alter(data);
    });
    t.mock.method(proto, 'appendEvent', function (e, fact, ...args) {
      if (ending(e)) {
        receipt = fact;
        kind = e.data.status;
        if (cut === 'event') alter(e.data);
      }
      return appendEvent.call(this, e, fact, ...args);
    });
    t.mock.method(proto, 'put', function (key, value) {
      if (cut === 'metadata' && key === 'lifecycle' && value.lifecycle_state !== 'running')
        return put.call(this, key, alter(structuredClone(value)));
      return put.call(this, key, value);
    });
    await assert.rejects(drain(stop), { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    assert.equal(changes, 1);
    assert.equal(kind, stop === 'pause' ? null : stop === 'cancel' ? 'cancelled' : 'success');
    assert.equal(receipt.committed, false);
    assert.equal(receipt.derived, 0);
    assert.equal(receipt.accepted, false);
    assert.equal(seen.at(-1).type, 'page_result');
    const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
    const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json)), seen);
      const meta = key => JSON.parse(db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? 'null');
      assert.equal(meta('lifecycle').lifecycle_state, 'running');
      assert.equal(meta('not_before'), 0);
      assert.equal(meta('paused_at'), null);
    } finally { db.close(); }
    assert.deepEqual(await events(dir), seen);
    const state = await readRun(id, { data_dir });
    assert.equal(state.lifecycle_state, 'running');
    assert.equal(state.seq, seen.length);
    assert.equal(state.resumable, true);
    const before = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(before.records, 1);
    assert.equal(before.snapshot_seq, state.seq);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'run_finished']);
    assert.equal(rest[0].seq, receipt.seq);
    const end = rest.at(-1).data;
    assert.equal(end.status, 'success');
    assert.equal(end.counts.attempts, 1);
    assert.equal(site.hits.length, 1);
    assert.deepEqual(await readRun(id, { data_dir }), end);
    assert.deepEqual(await stateFile(dir), end);
    assert.deepEqual(await events(dir), [...seen, ...rest]);
    const after = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(after.records, 1);
    assert.deepEqual(await readFile(join(data_dir, after.path)), await readFile(join(data_dir, before.path)));
  });
}

// A different finish time can still describe a valid terminal journal.
// The writer must also compare it with the actual published snapshot.
for (const cut of ['snapshot', 'after', 'event']) {
  test('RF3 P4 requires the same finish time in ' + cut, async t => {
    const { site, data_dir, seen, drain } = await setup(t);
    const { snapshot, appendEvent } = RunStore.prototype;
    const shift = data => { data.finished_at = new Date(Date.parse(data.finished_at) + 1).toISOString(); };
    t.mock.method(RunStore.prototype, 'snapshot', async function (name, data) {
      const copy = structuredClone(data);
      if (cut === 'snapshot') shift(copy);
      await snapshot.call(this, name, copy);
      if (cut === 'after') shift(copy);
    });
    t.mock.method(RunStore.prototype, 'appendEvent', function (e, ...args) {
      if (e.type === 'run_finished' && cut !== 'snapshot') shift(e.data);
      return appendEvent.call(this, e, ...args);
    });
    await assert.rejects(drain(), { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    const id = seen[0].run_id;
    assert.ok(!seen.some(ending));
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest[0].seq, seen.length + 1);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.equal(site.hits.length, 1);
  });
}

for (const path of ['/ok', '/status/404', '/status/429']) {
  test('RF3 P4 accepts reordered snapshot fields and preserves the decision ' + path, async t => {
    const { site, data_dir, seen, drain } = await setup(t, path);
    const { snapshot } = RunStore.prototype;
    t.mock.method(RunStore.prototype, 'snapshot', function (name, data) {
      return snapshot.call(this, name, Object.fromEntries(Object.entries(data).reverse()));
    });
    await drain();
    const id = seen[0].run_id, dir = join(data_dir, 'runs', id), first = seen.at(-1).data;
    assert.equal(first.status, path === '/ok' ? 'success' : path === '/status/404' ? 'failed' : null);
    if (path === '/status/429') {
      for (let i = 0; i < 2; i++) {
        const rest = await Array.fromAsync(resume(id, { data_dir }));
        assert.deepEqual(rest.map(e => e.type), ['run_paused']);
        assert.equal(rest[0].data.not_before, first.not_before);
        assert.equal(rest[0].data.paused_ms, first.paused_ms);
        seen.push(...rest);
      }
    }
    assert.equal(site.hits.length, 1);
    assert.deepEqual(await events(dir), seen);
    assert.deepEqual(await stateFile(dir), seen.at(-1).data);
    assert.deepEqual(await readRun(id, { data_dir }), seen.at(-1).data);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, Number(path === '/ok'));
  });
}
