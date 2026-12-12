import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, readRun, exportRun } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { Channel } from '../dist/core/channel.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, path) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 15000 } });
  if (path === '/items') config.extraction = { ...config.extraction, item_selector: 'article' };
  const options = { source: config, data_dir };
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
  return { site, options, request, data_dir };
}
async function drain(stream, events = []) {
  for await (const event of stream) events.push(event);
  return events;
}
const ending = e => e.type === 'run_finished' || e.type === 'run_paused';
const selected = (events, type) => events.filter(e => e.type === type);

function journal(dir) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try {
    const events = db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json));
    assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
    return { events, job: db.prepare('SELECT attempts,status,reported FROM jobs').get(),
      records: db.prepare('SELECT record_key,acknowledged FROM records ORDER BY id').all() };
  } finally { db.close(); }
}

// Inject inside an actual SQLite transaction, at each derived append, or on
// either side of channel acceptance. No replacement store or fake journal.
function inject(t, target, ordinal, window, stop, error) {
  const probe = { hits: 0, facts: [] };
  let active, db, page, matching = 0, lines = 0;
  const hit = () => { probe.hits++; stop(); throw error; };
  const p = RunStore.prototype;
  const { commitPage, appendEvent, append } = p;
  t.mock.method(p, 'commitPage', async function (result, records, batch, fact) {
    probe.page = fact;
    page = target === 'page';
    if (page) db = this.db;
    try {
      const added = await commitPage.call(this, result, records, batch, fact);
      if (page && window === 'after') hit();
      return added;
    } finally { page = false; db = undefined; }
  });
  t.mock.method(p, 'appendEvent', async function (event, fact, admit) {
    if (event.type !== target) return appendEvent.call(this, event, fact, admit);
    probe.facts.push(fact);
    if (++matching !== ordinal) return appendEvent.call(this, event, fact, admit);
    active = event;
    db = this.db;
    try { return await appendEvent.call(this, event, fact, admit); }
    finally { db = undefined; }
  });
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (window === 'rollback' && this === db && sql === 'COMMIT') hit();
    return exec.call(this, sql);
  });
  t.mock.method(p, 'append', async function (file, value, progress) {
    const affected = page ? ++lines === ordinal : value === active;
    if (affected && window === 'append') hit();
    await append.call(this, file, value, progress);
    if (affected && window === 'synced') hit();
  });
  const put = Channel.prototype.put;
  t.mock.method(Channel.prototype, 'put', async function (event, receipt) {
    if (event === active && window === 'send') hit();
    await put.call(this, event, receipt);
    if (event === active && window === 'received') hit();
  });
  return probe;
}

const cases = [
  ['page', 1, 'rollback'], ['page', 1, 'after'],
  ...['rollback', 'append', 'synced', 'send', 'received'].map(w => ['page_result', 1, w]),
];
const records = [1, 2].flatMap(n => [
  ['page', n, 'append'], ['page', n, 'synced'],
  ...['rollback', 'append', 'synced', 'send', 'received'].map(w => ['record_committed', n, w]),
]);

for (const success of [true, false]) for (const action of ['none', 'pause', 'cancel'])
for (const [target, ordinal, window] of success ? [...cases, ...records] : cases) {
  test(['RF3', success ? 'success' : 'failure', action, target, ordinal, window].join(' '), async t => {
    const { site, options, request, data_dir } = await setup(t, success ? '/items' : '/status/404');
    const control = new AbortController(), events = [];
    if (action !== 'none') options[action === 'pause' ? 'pause_signal' : 'signal'] = control.signal;
    const probe = inject(t, target, ordinal, window, () => { if (action !== 'none') control.abort(); },
      new CollectorError('STORAGE_ERROR', 'fixture', 'Injected local write failure.'));
    await assert.rejects(drain(collect(request, options), events), { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    assert.equal(probe.hits, 1);
    assert.ok(!events.some(ending));
    const id = events[0].run_id, dir = join(data_dir, 'runs', id), hits = site.hits.length;
    const before = await readRun(id, { data_dir }), snap = journal(dir);
    const committed = target !== 'page' || window !== 'rollback';
    const total = success ? 2 : 0;
    const ack = target === 'page' ? 0 : target === 'page_result' ? total : ordinal - Number(window === 'rollback');
    assert.equal(before.lifecycle_state, 'running');
    assert.equal(before.resumable, true);
    assert.equal(before.seq, snap.events.length);
    assert.equal(before.counts.attempts, 1);
    assert.equal(before.counts.records, committed ? total : 0);
    assert.equal(snap.job.status, !committed ? 'pending' : success ? 'success' : 'failed');
    assert.equal(snap.job.reported, Number(target === 'page_result' && window !== 'rollback'));
    assert.deepEqual(snap.records.map(r => r.acknowledged), snap.records.map((_, i) => Number(i < ack)));
    assert.equal(probe.page.committed, committed);
    assert.equal(probe.page.derived, !committed ? 0 : target === 'page' && window !== 'after' ? ordinal - Number(window === 'append') : total);
    const lines = async name => (await readFile(join(dir, name + '.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal((await lines('records')).length, probe.page.derived);
    assert.equal((await lines('events')).length, before.seq - Number(target !== 'page' && window === 'append'));
    if (target !== 'page') {
      const fact = probe.facts.at(-1);
      assert.equal(fact.seq, before.seq + Number(window === 'rollback'));
      assert.equal(fact.committed, window !== 'rollback');
      assert.equal(fact.derived, Number(['synced', 'send', 'received'].includes(window)));
      assert.equal(fact.accepted, window === 'received');
      assert.equal(selected(events, target).length, ordinal - Number(window !== 'received'));
      if (target === 'record_committed') {
        assert.equal(fact.record_key, snap.records[ordinal - 1].record_key);
        assert.ok(fact.content_hash);
        if (ordinal === 2) assert.equal(probe.facts[0].accepted, true);
      } else assert.equal(fact.request_id, probe.page.request_id);
    }
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, before.counts.records);
    const rest = await drain(resume(id, { data_dir })), end = rest.at(-1).data;
    assert.equal(rest[0].seq, before.seq + 1);
    assert.equal(end.status, success ? 'success' : 'failed');
    assert.equal(end.counts.attempts, 1 + Number(!committed && success));
    assert.equal(site.hits.length - hits, Number(!committed && success));
    assert.equal(end.counts.records, total);
    assert.equal(selected(rest, 'record_committed').length, total - ack);
    assert.equal(selected(rest, 'page_result').length, 1 - snap.job.reported);
    assert.deepEqual(await readRun(id, { data_dir }), end);
    const done = journal(dir);
    assert.equal(done.job.reported, 1);
    assert.equal(done.job.attempts, end.counts.attempts);
    assert.equal(selected(done.events, 'page_result').length, 1);
    assert.equal(selected(done.events, 'record_committed').length, total);
    assert.equal(done.events.length, end.seq);
    assert.deepEqual(await lines('events'), done.events);
    const output = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(output.snapshot_seq, end.seq);
    assert.deepEqual(JSON.parse(await readFile(join(data_dir, output.path), 'utf8')), await lines('records'));
  });
}

for (const type of ['run_finished', 'run_paused']) for (const window of ['rollback', 'append', 'synced', 'send', 'received']) {
  test('RF3 ending ' + type + ' ' + window + ' plus late cancellation', async t => {
    const { site, options, request, data_dir } = await setup(t, '/ok');
    const pause = new AbortController(), cancel = new AbortController(), events = [];
    const probe = inject(t, type, 1, window, () => cancel.abort(), new CollectorError('STORAGE_ERROR', 'fixture', 'Ending failure.'));
    await assert.rejects(async () => {
      for await (const e of collect(request, { ...options, signal: cancel.signal, pause_signal: pause.signal })) {
        events.push(e);
        if (type === 'run_paused' && e.type === 'record_committed') pause.abort();
      }
    }, { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    const id = events[0].run_id, state = await readRun(id, { data_dir }), hits = site.hits.length;
    const committed = window !== 'rollback';
    assert.equal(probe.hits, 1);
    assert.equal(probe.facts[0].committed, committed);
    assert.equal(probe.facts[0].accepted, window === 'received');
    assert.equal(events.some(ending), window === 'received');
    const log = journal(join(data_dir, 'runs', id)).events;
    assert.equal(log.length, state.seq);
    assert.equal(log.filter(ending).length, Number(committed));
    assert.equal(state.lifecycle_state, !committed ? 'running' : type === 'run_finished' ? 'completed' : 'paused');
    if (committed) assert.deepEqual(state, log.at(-1).data);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    if (committed && type === 'run_finished') {
      await assert.rejects(drain(resume(id, { data_dir })), { code: 'RESUME_INCOMPATIBLE' });
    } else {
      const rest = await drain(resume(id, { data_dir }));
      assert.equal(rest[0].seq, state.seq + 1);
      assert.equal(rest.at(-1).data.status, 'success');
      assert.equal(selected(rest, 'record_committed').length, 0);
    }
    assert.equal(site.hits.length, hits);
  });
}

for (const target of ['attempt_result', 'record_committed', 'page_result']) {
  test('RF3 retryable delivery failure cannot become a second attempt result ' + target, async t => {
    const { options, request, data_dir, site } = await setup(t, '/ok');
    const events = [];
    const probe = inject(t, target, 1, 'send', () => {}, new CollectorError('HTTP_ERROR', 'output', 'Delivery failed.', true));
    await assert.rejects(drain(collect(request, options), events), { code: 'HTTP_ERROR', stage: 'output' });
    t.mock.restoreAll();
    assert.equal(probe.hits, 1);
    assert.equal(site.hits.length, 1);
    const id = events[0].run_id, snap = journal(join(data_dir, 'runs', id));
    assert.equal(selected(snap.events, 'attempt_result').length, 1);
    assert.equal(snap.events.at(-1).type, target);
    assert.equal(snap.job.status, target === 'attempt_result' ? 'pending' : 'success');
    const end = (await drain(resume(id, { data_dir }))).at(-1);
    assert.equal(end.data.status, 'success');
    assert.equal(end.data.counts.attempts, target === 'attempt_result' ? 2 : 1);
  });
}

for (const action of ['pause', 'cancel']) test('RF3 queued stop at ending admission ' + action, async t => {
  const { options, request, data_dir } = await setup(t, '/ok');
  const control = new AbortController(), append = RunStore.prototype.appendEvent;
  let injected = false;
  t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
    if (ending(event) && !injected) { injected = true; queueMicrotask(() => control.abort()); }
    return append.call(this, event, ...args);
  });
  options[action === 'pause' ? 'pause_signal' : 'signal'] = control.signal;
  const result = await drain(collect(request, options)), last = result.at(-1);
  assert.equal(injected, true);
  assert.equal(last.data.lifecycle_state, action === 'pause' ? 'paused' : 'cancelled');
  assert.deepEqual(last.data, await readRun(last.run_id, { data_dir }));
  assert.deepEqual(journal(join(data_dir, 'runs', last.run_id)).events.filter(ending), [last]);
});

test('RF3 missing run_started delivery leaves a single unclaimed run', async t => {
  const { site, options, request, data_dir } = await setup(t, '/ok');
  const events = [];
  const probe = inject(t, 'run_started', 1, 'send', () => {}, new Error('disconnected'));
  await assert.rejects(drain(collect(request, options), events), { code: 'INTERNAL_ERROR' });
  assert.equal(events.length, 0);
  assert.equal(site.hits.length, 0);
  // The fixture can observe this id internally. The consumer cannot infer it.
  const state = await readRun(probe.facts[0].run_id, { data_dir });
  assert.equal(state.seq, 1);
  assert.equal(state.counts.attempts, 0);
  assert.equal(state.lifecycle_state, 'running');
});

for (const type of ['record_committed', 'page_result']) test('RF3 refuses a second ' + type + ' acknowledgment', async t => {
  const { options, request, data_dir } = await setup(t, '/ok');
  const append = RunStore.prototype.appendEvent;
  let checked = false;
  t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    const result = await append.call(this, event, ...args);
    if (event.type === type) {
      await assert.rejects(append.call(this, { ...event, seq: event.seq + 1 }), { code: 'STORAGE_ERROR' });
      assert.equal(this.seq, event.seq);
      checked = true;
    }
    return result;
  });
  const last = (await drain(collect(request, options))).at(-1);
  assert.equal(checked, true);
  assert.equal(last.data.status, 'success');
  assert.deepEqual(await readRun(last.run_id, { data_dir }), last.data);
});
