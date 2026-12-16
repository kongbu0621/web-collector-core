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

async function setup(t, failed, paths = [failed ? '/status/404' : '/items']) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-ack-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false });
  if (paths[0] === '/items') config.extraction.item_selector = 'article';
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) };
  return { site, data_dir, stream: collect(request, { data_dir, source: config }) };
}

function journal(dir, action) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try { return action(db); } finally { db.close(); }
}

const lines = async (dir, name) => (await readFile(join(dir, name + '.jsonl'), 'utf8')).trim()
  .split('\n').filter(Boolean).map(JSON.parse);

// Every replacement passes the event schema. Most even retain the exact
// identity used by the UPDATE. The store must reject them before COMMIT.
const cases = [
  ['record envelope', 0, e => { e.run_id = randomUUID(); }],
  ['record body', 0, e => { e.data.run_id = randomUUID(); }],
  ['record source', 1, e => { e.data.source_id = 'other'; }],
  ['record payload', 1, e => { e.data.payload.title = 'changed'; }],
  ['record URL', 1, e => { e.data.url += '?changed'; }],
  ['second record first', 0, (e, store) => { e.data = store.unacknowledgedRecords()[1]; }],
  ['premature page', 0, pageInstead],
  ['premature page', 1, pageInstead],
  ['page envelope', 2, e => { e.run_id = randomUUID(); }],
  ['page count', 2, e => { e.data.record_count++; }],
  ['page attempt', 2, e => { e.data.attempt_count++; }],
  ['page discovery', 2, e => { e.data.discovery.duplicates++; }],
  ['failed page error', 0, e => { e.data.error.message = 'different'; }],
  ['failed page status', 0, e => { e.data.page_status = 'cancelled'; }],
];

function pageInstead(event, store) {
  event.type = 'page_result';
  event.data = store.unreportedPages()[0];
}

for (const replay of [false, true]) for (const [label, confirmed, replace] of cases) {
  test(`RF3 ${replay ? 'replay' : 'live'} rejects ${label} after ${confirmed} records`, async t => {
    const failed = label.startsWith('failed');
    const { site, stream, data_dir } = await setup(t, failed);
    const { appendEvent } = RunStore.prototype;
    let interrupted = false, count = 0, receipt;
    const mock = t.mock.method(RunStore.prototype, 'appendEvent', function (event, progress, ...rest) {
      if (!receipt && ['page_result', 'record_committed'].includes(event.type)) {
        if (count === confirmed) {
          if (replay && !interrupted) {
            interrupted = true;
            throw new Error('interrupt before P2');
          }
          receipt = progress;
          replace(event, this);
        } else count++;
      }
      return appendEvent.call(this, event, progress, ...rest);
    });
    const seen = [];
    async function drain(iterator) {
      for await (const event of iterator) seen.push(event);
    }
    await assert.rejects(drain(stream), { code: 'STORAGE_ERROR' });
    const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
    if (replay) {
      assert.equal(interrupted, true);
      assert.equal(receipt, undefined);
      await assert.rejects(drain(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    }
    mock.mock.restore();
    assert.equal(receipt.committed, false);
    assert.equal(receipt.derived, 0);
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.seq, seen.length + 1);
    assert.deepEqual(await lines(dir, 'events'), seen);
    journal(dir, db => {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, seen.length);
      assert.equal(db.prepare('SELECT reported FROM jobs').get().reported, 0);
      const flags = db.prepare('SELECT acknowledged FROM records ORDER BY id').all().map(r => r.acknowledged);
      assert.deepEqual(flags, failed ? [] : [Number(confirmed >= 1), Number(confirmed === 2)]);
    });
    const state = await readRun(id, { data_dir });
    assert.equal(state.seq, seen.length);
    assert.equal(state.resumable, true);
    const report = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(report.records, failed ? 0 : 2);
    assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), await lines(dir, 'records'));
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(rest[0].seq, receipt.seq);
    assert.equal(rest.at(-1).data.status, failed ? 'failed' : 'success');
    const all = [...seen, ...rest];
    assert.deepEqual(await lines(dir, 'events'), all);
    assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i + 1));
    assert.equal(all.filter(e => e.type === 'page_result').length, 1);
    assert.deepEqual(all.filter(e => e.type === 'record_committed').map(e => e.data), await lines(dir, 'records'));
    assert.deepEqual(await readRun(id, { data_dir }), rest.at(-1).data);
    assert.equal(site.hits.length, 1);
  });
}

// Old v4 rows can use different key order or whitespace. Only the decoded
// values matter, even when P2 resumes without the pending_records index.
for (const indexed of [false, true]) for (const confirmed of [0, 1, 2]) {
  test(`RF3 formatted P1 rows after ${confirmed} acknowledgements with index=${indexed}`, async t => {
    const { site, stream, data_dir } = await setup(t, false);
    const { appendEvent } = RunStore.prototype;
    let count = 0, id;
    const mock = t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if (['record_committed', 'page_result'].includes(event.type) && count++ === confirmed)
        throw new Error('interrupt before P2');
      return appendEvent.call(this, event, ...args);
    });
    await assert.rejects(async () => {
      for await (const event of stream) id = event.run_id;
    }, { code: 'STORAGE_ERROR' });
    mock.mock.restore();
    const dir = join(data_dir, 'runs', id);
    journal(dir, db => {
      if (!indexed) db.exec('DROP INDEX IF EXISTS pending_records');
      const format = text => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse()), null, 2);
      for (const row of db.prepare('SELECT id,json FROM records').all())
        db.prepare('UPDATE records SET json=? WHERE id=?').run(format(row.json), row.id);
      db.prepare('UPDATE jobs SET result=?').run(format(db.prepare('SELECT result FROM jobs').get().result));
    });
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(rest.map(e => e.type), ['run_resumed', ...Array(2 - confirmed).fill('record_committed'),
      'page_result', 'run_finished']);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
    assert.equal(site.hits.length, 1);
  });
}

test('RF3 a fully deduplicated page needs no new record acknowledgement', async t => {
  const { stream, data_dir } = await setup(t, false, ['/ok', '/redirect']);
  const events = await Array.fromAsync(stream);
  assert.deepEqual(events.filter(e => e.type === 'page_result').map(e => e.data.record_count), [1, 1]);
  assert.equal(events.filter(e => e.type === 'record_committed').length, 1);
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal((await exportRun(events[0].run_id, { data_dir, format: 'json' })).records, 1);
});
