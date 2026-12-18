import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, exportRun, executeCleanup, planCleanup, readRun } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const select = (events, type) => events.filter(e => e.type === type);

async function setup(t, paths = ['/items']) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf0-delivery-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false });
  if (paths[0] === '/items') config.extraction.item_selector = 'article';
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) };
  return { site, data_dir, options: { source: config, data_dir }, request };
}

// Resequence the remaining events and their mirrors. A hole in seq or a stale
// last_attempt would obscure the delivery-order error being tested.
function rewrite(dir, events, change) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    db.exec('BEGIN');
    change(db, events);
    db.exec('DELETE FROM events');
    const insert = db.prepare('INSERT INTO events VALUES(?,?)');
    for (const [index, event] of events.entries()) {
      event.seq = index + 1;
      if (event.type === 'run_finished' || event.type === 'run_paused') {
        event.data.seq = event.seq;
        db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(event.data));
      }
      if (event.type === 'attempt_result')
        db.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(JSON.stringify(event), event.data.request_id);
      insert.run(event.seq, JSON.stringify(event));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

async function rejectDamaged(env, events, change) {
  const { site, data_dir } = env, id = events[0].run_id, dir = join(data_dir, 'runs', id);
  rewrite(dir, events, change);
  const files = () => Promise.all(['run.sqlite', 'events.jsonl', 'records.jsonl', 'state.json'].map(f => readFile(join(dir, f))));
  const before = await files(), hits = site.hits.length, received = [];
  if (events.at(-1).type !== 'run_finished') {
    await assert.rejects(async () => {
      for await (const e of resume(id, { data_dir })) received.push(e);
    }, { code: 'STORAGE_ERROR' });
    assert.deepEqual(received, []);
  } else {
    const selection = { data_dir, run_ids: [id], retain_days: 0 };
    assert.equal((await planCleanup(selection)).entries.find(row => row.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
  }
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  assert.equal((await readdir(data_dir)).includes('exports'), false);
  assert.equal(site.hits.length, hits);
  assert.deepEqual(await files(), before);
}

for (const stop of ['paused', 'cancelled']) for (const lost of [1, 2]) {
  test(`RF0 refuses ${lost} pending records after a reported page when ${stop}`, async t => {
    const env = await setup(t), control = new AbortController(), events = [];
    const key = stop === 'paused' ? 'pause_signal' : 'signal';
    for await (const e of collect(env.request, { ...env.options, [key]: control.signal })) {
      events.push(e);
      if (e.type === 'page_result') control.abort();
    }
    assert.equal(events.at(-1).data.lifecycle_state, stop);
    assert.equal(select(events, 'record_committed').length, 2);
    await rejectDamaged(env, events, (db, rows) => {
      const last = rows.findIndex(e => e.type === 'page_result');
      rows.splice(last - lost, lost);
      assert.equal(db.prepare('UPDATE records SET acknowledged=0 WHERE id>?').run(2 - lost).changes, lost);
    });
  });
}

for (const paths of [['/status/404', '/status/410'], ['/ok', '/redirect', '/status/404']]) {
  test('RF0 refuses stale page acknowledgements before later work: ' + paths.join(', '), async t => {
    const env = await setup(t, paths), pause = new AbortController(), events = [];
    for await (const event of collect(env.request, { ...env.options, pause_signal: pause.signal })) {
      events.push(event);
      if (select(events, 'page_result').length === paths.length) pause.abort();
    }
    assert.equal(events.at(-1).type, 'run_paused');
    await rejectDamaged(env, events, (db, rows) => {
      for (const page of select(rows, 'page_result')) {
        if (paths.length === 3 && !page.data.url.endsWith('/redirect')) continue;
        rows.splice(rows.indexOf(page), 1);
        assert.equal(db.prepare('UPDATE jobs SET reported=0 WHERE id=?').run(page.data.request_id).changes, 1);
      }
    });
  });
}

async function interrupt(t, env, kind, ordinal) {
  const original = RunStore.prototype.appendEvent;
  let calls = 0;
  t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
    if (event.type === kind && ++calls === ordinal) throw new Error('interrupt before acknowledgement');
    return original.call(this, event, ...args);
  });
  const events = [];
  await assert.rejects(async () => {
    for await (const e of collect(env.request, env.options)) events.push(e);
  }, { code: 'STORAGE_ERROR' });
  t.mock.restoreAll();
  assert.equal(calls, ordinal);
  return events;
}

for (const confirmed of [0, 1, 2]) {
  test('RF0 resumes an intact page with ' + confirmed + ' acknowledged records', async t => {
    const env = await setup(t), { site, data_dir } = env;
    const events = await interrupt(t, env, confirmed === 2 ? 'page_result' : 'record_committed', confirmed === 2 ? 1 : confirmed + 1);
    const id = events[0].run_id, hits = site.hits.length;
    const report = await exportRun(id, { data_dir, format: 'json' });
    const rows = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
    assert.deepEqual(rows.map(r => r.payload.title), ['First', 'Second']);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(select(rest, 'record_committed').map(e => e.data), rows.slice(confirmed));
    assert.equal(select(rest, 'page_result').length, 1);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.deepEqual(await readRun(id, { data_dir }), rest.at(-1).data);
    assert.equal(site.hits.length, hits);
    assert.deepEqual([...events, ...rest].map(e => e.seq), Array.from({ length: events.length + rest.length }, (_, i) => i + 1));
  });
}

for (const fault of ['wrong URL', 'missing page', 'empty page']) {
  test('RF0 validates the pending record against its own response: ' + fault, async t => {
    const env = await setup(t, ['/ok', '/redirect', '/query?id=last']);
    env.options.source.extraction.id_field = 'title';
    const events = await interrupt(t, env, 'record_committed', 2);
    const pages = select(events, 'page_result');
    assert.equal(pages.length, 2);
    assert.equal(pages[0].data.final_url, pages[1].data.final_url);
    // A stable ID has the same key at either URL. The first two responses
    // have spare capacity after deduplication, but neither owns this row.
    await rejectDamaged(env, events, db => {
      assert.equal(db.prepare("UPDATE records SET json=json_set(json,'$.url',?) WHERE acknowledged=0")
        .run(pages[0].data.final_url).changes, 1);
      if (fault === 'missing page')
        assert.equal(db.prepare("UPDATE jobs SET status='pending', result=NULL WHERE reported=0").run().changes, 1);
      if (fault === 'empty page')
        assert.equal(db.prepare(`UPDATE jobs SET result=json_set(result,'$.record_count',0,'$.validation','valid_empty',
          '$.final_url',?) WHERE reported=0`).run(pages[0].data.final_url).changes, 1);
    });
  });
}

test('RF0 early consumer return preserves export of a committed page with incomplete delivery', async t => {
  const { request, options, data_dir } = await setup(t);
  let id;
  for await (const e of collect(request, options)) {
    id = e.run_id;
    if (e.type === 'attempt_result') break;
  }
  const state = await readRun(id, { data_dir });
  assert.equal(state.status, 'cancelled');
  const entries = (await readFile(join(data_dir, 'runs', id, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(select(entries, 'page_result').length, 0);
  assert.equal(select(entries, 'record_committed').length, 1);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
});

test('RF0 resumes a fully deduplicated redirect without another record or request', async t => {
  const env = await setup(t, ['/ok', '/redirect']), { site, data_dir } = env;
  const events = await interrupt(t, env, 'page_result', 2);
  const id = events[0].run_id, hits = site.hits.length;
  const rest = await Array.fromAsync(resume(id, { data_dir }));
  assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
  assert.equal(rest[1].data.record_count, 1);
  assert.equal(rest.at(-1).data.status, 'success');
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
  assert.equal(site.hits.length, hits);
});

async function python(env, events) {
  const cli = join(env.data_dir, 'stream.mjs'), config = join(env.data_dir, 'source.json');
  await writeFile(cli, 'for (const event of ' + JSON.stringify(events) + ') console.log(JSON.stringify(event));');
  await writeFile(config, JSON.stringify(env.options.source));
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['examples/python-consumer.py', '--cli', cli, '--source', config, '--data-dir', env.data_dir],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

for (const reader of ['SQLite', 'Python']) for (const prior of [0, 1]) {
  test(`RF0 later rows cannot satisfy an earlier page in ${reader} with ${prior} unrelated rows`, async t => {
    const env = await setup(t, prior ? ['/query?id=first', '/ok', '/redirect'] : ['/ok', '/redirect']);
    const events = await Array.fromAsync(collect(env.request, env.options));
    assert.equal(select(events, 'record_committed').length, prior + 1);
    assert.equal(select(events, 'page_result').length, prior + 2);
    if (reader === 'Python') assert.equal((await python(env, events)).status, 0);
    const [row] = events.splice(events.findLastIndex(e => e.type === 'record_committed'), 1);
    events.splice(events.findLastIndex(e => e.type === 'page_result'), 0, row);
    events.forEach((e, i) => { e.seq = i + 1; });
    if (reader === 'SQLite') return rejectDamaged(env, events, () => {});
    const rejected = await python(env, events);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Invalid successful page/);
    assert.equal(rejected.stdout.split('\n').filter(Boolean).length, prior);
  });
}

test('RF0 a stable ID can be reused by another response in a full stream', async t => {
  const env = await setup(t, ['/query?id=same&a=1', '/query?id=same&a=2']);
  env.options.source.extraction.id_field = 'title';
  const events = await Array.fromAsync(collect(env.request, env.options));
  assert.equal(select(events, 'record_committed').length, 1);
  const pages = select(events, 'page_result');
  assert.equal(pages.length, 2);
  assert.notEqual(pages[0].data.final_url, pages[1].data.final_url);
  assert.deepEqual(pages.map(e => e.data.record_count), [1, 1]);
  assert.equal((await python(env, events)).status, 0);
  assert.equal((await exportRun(events[0].run_id, { data_dir: env.data_dir, format: 'json' })).records, 1);
});
