import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const proto = RunStore.prototype;
const { appendEvent, put } = proto;
const warning = () => new CollectorError('TIMEOUT', 'scheduler', 'Stopped before scheduling.');
const lines = async dir => (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);

function journal(dir) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try {
    return {
      events: db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json)),
      meta: db.prepare('SELECT key, value FROM meta ORDER BY key').all(),
    };
  } finally { db.close(); }
}

// Stop before the first event, during P2, or between the page and its ending.
// A normal pause also exercises the pause clock and the previous lifecycle.
async function setup(t, mode) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-transition-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const pause = new AbortController();
  const start = () => collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] },
    { data_dir, source: source({ respect_robots_txt: false }), pause_signal: pause.signal });
  if (mode === 'fresh' || mode === 'warning') return { site, data_dir, stream: start() };
  let id;
  const stop = { empty: 'run_started', pending: 'record_committed', running: 'run_paused' }[mode];
  t.mock.method(proto, 'appendEvent', function (event, ...args) {
    id = event.run_id;
    if (event.type === stop) throw new CollectorError('STORAGE_ERROR', 'storage', 'Interrupted.');
    return appendEvent.call(this, event, ...args);
  });
  const drain = async () => {
    for await (const e of start()) if (e.type === 'record_committed') pause.abort();
  };
  if (stop) await assert.rejects(drain(), storage);
  else await drain();
  t.mock.restoreAll();
  const before = await readRun(id, { data_dir });
  assert.equal(before.lifecycle_state, mode === 'paused' ? 'paused' : 'running');
  assert.equal(before.counts.records, Number(mode !== 'empty'));
  return { site, data_dir, id, before, stream: resume(id, { data_dir }) };
}

const starts = {
  hash: e => { e.data.config_hash = 'other'; },
  source: e => { e.data.source_id = 'other'; },
  version: e => { e.data.source_version = 'other'; },
  adapter: e => { e.data.source_adapter = { api_version: '1', id: 'extra', version: '1',
    sha256: '0'.repeat(64), seeds_hash: '1'.repeat(64) }; },
  'missing start': e => { e.type = 'warning'; e.data = warning().toJSON(); },
};
const resumes = {
  hash: starts.hash,
  epoch: e => { e.data.epoch = randomUUID(); },
  elapsed: e => { e.data.elapsed_ms++; },
  previous: e => { e.data.previous_state = e.data.previous_state === 'paused' ? 'running' : 'paused'; },
  'second start': (e, prior) => { e.type = 'run_started'; e.data = prior.events[0].data; },
};
const warnings = {
  backend: e => { e.data.backend = 'impit'; },
  attempt: e => { e.data.attempt_count = 1; },
  paused: e => { e.data.code = 'PAUSED'; },
  cancelled: e => { e.data.code = 'CANCELLED'; },
  storage: e => { e.data.code = 'STORAGE_ERROR'; },
};
const metadata = {
  paused_at: () => 1,
  paused_ms: value => value + 1,
  not_before: () => Date.now() + 60000,
  lifecycle: value => ({ ...value, stop_reason: 'other' }),
};

for (const mode of ['fresh', 'empty', 'running', 'paused', 'pending', 'warning']) {
  const first = mode === 'fresh' || mode === 'empty';
  const target = first ? 'run_started' : mode === 'warning' ? 'warning' : 'run_resumed';
  const cases = first ? starts : mode === 'warning' ? warnings : resumes;
  const fields = mode === 'paused' ? { ...cases, ...metadata } : cases;
  for (const [field, change] of Object.entries(fields)) {
    test('RF3 rejects transition ' + mode + ' ' + field, async t => {
      const { site, data_dir, id, before, stream } = await setup(t, mode);
      let prior, receipt, dir, runId, changes = 0;
      const seen = [];
      if (mode === 'warning') t.mock.method(proto, 'pending', () => { throw warning(); });
      t.mock.method(proto, 'appendEvent', function (e, fact, ...args) {
        if (e.type === target) {
          receipt = fact;
          runId = e.run_id;
          dir = join(data_dir, 'runs', runId);
          prior = journal(dir);
          if (Object.hasOwn(cases, field)) { change(e, prior); changes++; }
        }
        return appendEvent.call(this, e, fact, ...args);
      });
      if (Object.hasOwn(metadata, field)) t.mock.method(proto, 'put', function (key, value) {
        if (key === field) { changes++; value = change(value); }
        return put.call(this, key, value);
      });
      await assert.rejects(async () => { for await (const event of stream) seen.push(event); }, storage);
      t.mock.restoreAll();
      assert.equal(changes, 1);
      assert.equal(receipt.committed, false);
      assert.equal(receipt.derived, 0);
      assert.equal(receipt.accepted, false);
      assert.deepEqual(seen.map(e => e.type), mode === 'warning' ? ['run_started'] : []);
      if (id) assert.equal(runId, id);
      assert.deepEqual(journal(dir), prior);
      assert.deepEqual(await lines(dir), prior.events);
      const state = await readRun(runId, { data_dir });
      if (before) assert.deepEqual(state, before);
      assert.equal(state.seq, prior.events.length);
      assert.equal(site.hits.length, Number(!first && mode !== 'warning'));
      const report = await exportRun(runId, { data_dir, format: 'json' });
      assert.equal(report.records, state.counts.records);
      assert.equal(report.snapshot_seq, state.seq);
      const rest = await Array.fromAsync(resume(runId, { data_dir }));
      assert.equal(rest[0].type, first ? 'run_started' : 'run_resumed');
      assert.equal(rest[0].seq, receipt.seq);
      assert.equal(rest.at(-1).data.status, 'success');
      const all = [...prior.events, ...rest];
      for (const kind of ['run_started', 'attempt_started', 'record_committed', 'page_result', 'run_finished'])
        assert.equal(all.filter(e => e.type === kind).length, 1);
      assert.deepEqual(journal(dir).events, all);
      assert.deepEqual(await lines(dir), all);
      assert.deepEqual(await readRun(runId, { data_dir }), rest.at(-1).data);
      assert.equal((await exportRun(runId, { data_dir, format: 'json' })).records, 1);
      assert.equal(site.hits.length, 1);
    });
  }
}

test('RF3 accepts a scheduler warning with no attempt', async t => {
  const { site, data_dir, stream } = await setup(t, 'warning');
  t.mock.method(proto, 'pending', () => { throw warning(); });
  const events = await Array.fromAsync(stream);
  assert.deepEqual(events.map(e => e.type), ['run_started', 'warning', 'run_finished']);
  const id = events[0].run_id;
  assert.deepEqual((await readRun(id, { data_dir })).errors, { TIMEOUT: 1 });
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
  assert.equal(site.hits.length, 0);
});

for (const mode of ['pending', 'paused']) {
  test('RF3 accepts consecutive recovery after interrupted resume ' + mode, async t => {
    const { site, data_dir, id, stream } = await setup(t, mode);
    const seen = [];
    t.mock.method(proto, 'appendEvent', function (e, ...args) {
      if (e.type !== 'run_resumed') throw new CollectorError('STORAGE_ERROR', 'storage', 'Interrupted.');
      return appendEvent.call(this, e, ...args);
    });
    await assert.rejects(async () => { for await (const e of stream) seen.push(e); }, storage);
    t.mock.restoreAll();
    assert.deepEqual(seen.map(e => e.type), ['run_resumed']);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest[0].type, 'run_resumed');
    assert.equal(rest[0].data.previous_state, 'running');
    assert.equal(rest[0].seq, seen[0].seq + 1);
    assert.notEqual(rest[0].data.epoch, seen[0].data.epoch);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    assert.equal(site.hits.length, 1);
  });
}
