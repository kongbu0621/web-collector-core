import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, executeCleanup, exportRun, planCleanup, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, paths) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-serial-')), site = await fixture();
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, run_timeout_ms: 90000, retry_transient_errors: true, retry_base_ms: 1,
  } });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: paths.map(p => site.base + p) };
  const start = options => collect(request, { data_dir, source: config, ...options });
  const inspect = id => exportRun(id, { data_dir, format: 'json' });
  async function consume(events, code, jobs) {
    const file = join(data_dir, 'input.json'), cli = join(data_dir, 'emit.mjs');
    await writeFile(file, JSON.stringify(jobs ? { jobs } : config));
    await writeFile(cli, 'for(const row of ' + JSON.stringify(events) + ') console.log(JSON.stringify(row));process.exitCode=' + code);
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--data-dir', data_dir, '--cli', cli, jobs ? '--jobs' : '--source', file],
      { encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    return result;
  }
  return { data_dir, site, config, request, start, inspect, consume };
}

// Make the redundant copies agree, including the final result of each job.
// The only contradiction left should be the order within this invocation.
function rewrite(path, events) {
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN; DELETE FROM events; UPDATE jobs SET last_attempt=NULL');
    const insert = db.prepare('INSERT INTO events VALUES(?,?)');
    for (const [i, event] of events.entries()) {
      event.seq = i + 1;
      if (event === events.at(-1)) {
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

function overlap(events, index) {
  const next = events.findLastIndex(e => e.type === 'attempt_started');
  assert.ok(next > index);
  events.splice(index, 0, ...events.splice(next, 1));
}

const cases = [
  ['two starts before a result', ['/ok', '/query?id=next'], rows => overlap(rows, 2), /Interleaved page attempts/],
  ['two starts before a pause', ['/ok', '/query?id=next'], rows => overlap(rows, 2), /Interleaved page attempts/, true],
  ['next start before failed page', ['/status/404', '/ok'], rows => overlap(rows, 3), /Interleaved page attempts/],
];
for (const [action, path, error] of [
  ['retry', '/retry-once', /Invalid attempt sequence/],
  ['failed page', '/status/404', /Invalid failed page/],
]) {
  cases.push([action + ' without result', [path], rows => {
    assert.equal(rows.splice(2, 1)[0].type, 'attempt_result');
  }, error]);
  cases.push([action + ' after valid result', [path], rows => {
    assert.equal(rows[2].data.outcome, 'failed');
    Object.assign(rows[2].data, { outcome: 'valid', error: null, not_before: null });
  }, error]);
}

for (const [name, paths, change, error, paused] of cases) {
  for (const target of ['SQLite', 'Python']) test('RF1 ' + target + ' rejects ' + name, async t => {
    const { data_dir, site, start, inspect, consume } = await setup(t, paths);
    const events = [], pause = new AbortController();
    let pages = 0;
    for await (const event of start({ pause_signal: pause.signal })) {
      events.push(event);
      if (event.type === 'page_result' && ++pages === paths.length && paused) pause.abort();
    }
    const id = events[0].run_id, end = events.at(-1);
    assert.equal(pages, paths.length);
    assert.equal(end.type, paused ? 'run_paused' : 'run_finished');
    const code = { success: 0, partial: 3, failed: 4, null: 5 }[end.data.status];
    const path = join(data_dir, 'runs', id, 'run.sqlite');
    if (target === 'Python') {
      const original = await consume(events, code);
      assert.equal(original.status, code, original.stderr);
    } else assert.equal((await inspect(id)).records, end.data.counts.records);
    change(events);
    rewrite(path, events);
    if (target === 'Python') {
      const result = await consume(events, code);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, error);
      assert.equal(result.stdout, '');
      return;
    }
    const before = await readFile(path), hits = site.hits.length;
    await assert.rejects(inspect(id), { code: 'STORAGE_ERROR' });
    if (paused) {
      const received = [];
      await assert.rejects(async () => {
        for await (const e of resume(id, { data_dir })) received.push(e);
      }, { code: 'STORAGE_ERROR' });
      assert.deepEqual(received, []);
    } else {
      const selection = { data_dir, run_ids: [id], retain_days: 0 };
      assert.equal((await planCleanup(selection)).entries.find(row => row.run_id === id).reason, 'invalid_journal');
      assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
    }
    assert.equal(site.hits.length, hits);
    assert.deepEqual(await readFile(path), before);
  });
}

for (const cut of ['attempt_started', 'attempt_result']) {
  test('RF1 permits a new attempt on resume after interrupted ' + cut, async t => {
    const { data_dir, start, inspect } = await setup(t, ['/ok']);
    const { appendEvent } = RunStore.prototype;
    const stop = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      const result = await appendEvent.call(this, event, ...args);
      if (event.type === cut) throw new Error('interrupted');
      return result;
    });
    let id;
    await assert.rejects(async () => {
      for await (const e of start()) id = e.run_id;
    }, { code: 'STORAGE_ERROR' });
    stop.mock.restore();
    const events = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(events[0].type, 'run_resumed');
    assert.equal(events.find(e => e.type === 'attempt_started').data.attempt_count, 2);
    assert.equal(events.at(-1).data.status, 'success');
    assert.equal((await inspect(id)).records, 1);
  });
}

test('RF1 Python permits interleaved sources with independent retries', async t => {
  const { data_dir, config, request, consume } = await setup(t, ['/retry-once']);
  const jobs = ['fixture', 'second'].map(source_id => ({
    source: { ...config, source_id }, request: { ...request, source_id, seed_urls: [request.seed_urls[0] + '?id=' + source_id] },
  }));
  const streams = [];
  for (const job of jobs) {
    const rows = await Array.fromAsync(collect(job.request, { data_dir, source: job.source }));
    assert.equal(rows.at(-1).data.counts.attempts, 2);
    streams.push(rows.map(event => ({ source_id: job.source.source_id, event })));
  }
  const result = await consume(streams[0].flatMap((row, i) => [row, streams[1][i]]), 0, jobs);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').map(row => JSON.parse(row).source_id), ['fixture', 'second']);
  assert.deepEqual(Object.keys(JSON.parse(result.stderr)).sort(), ['fixture', 'second']);
});
