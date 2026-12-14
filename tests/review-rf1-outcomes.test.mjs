import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { hash } from '../dist/contracts/hash.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const limit = 90000;
async function setup(t, paths, limits = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-outcomes-')), site = await fixture();
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, run_timeout_ms: limit, max_pages: 10, max_total_attempts: 10, ...limits,
  } });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) };
  const start = () => collect(request, { data_dir, source: config });
  const path = id => join(data_dir, 'runs', id, 'run.sqlite');
  function edit(id, fn) {
    const db = new DatabaseSync(path(id));
    try { return fn(db); } finally { db.close(); }
  }
  const marker = id => edit(id, db => db.prepare("SELECT value FROM meta WHERE key='run_timeout'").get()?.value);
  const inspect = id => exportRun(id, { data_dir, format: 'json' });
  async function rejected(id) {
    const bytes = await readFile(path(id));
    await assert.rejects(inspect(id), { code: 'STORAGE_ERROR' });
    const plan = await planCleanup({ data_dir, run_ids: [id], retain_days: 0 });
    assert.equal(plan.entries.find(e => e.run_id === id).reason, 'invalid_journal');
    assert.deepEqual(await readFile(path(id)), bytes);
  }
  async function replay(events, mode = 'source', valid = true) {
    const cli = join(data_dir, 'replay.mjs'), file = join(data_dir, 'input.json');
    const batch = mode === 'jobs';
    const rows = batch ? events.map(event => ({ source_id: config.source_id, event })) : events;
    const end = events.at(-1).data;
    const code = { failed: 4, partial: 3, success: 0, cancelled: 130, null: 5 }[end.status];
    await writeFile(file, JSON.stringify(batch ? { jobs: [{ source: config, request }] } : config));
    await writeFile(cli, 'for (const e of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(e));process.exitCode=' + code);
    const args = mode === 'resume' ? ['--run-id', end.run_id] : ['--' + mode, file];
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir, ...args], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, valid ? code : 1, result.stderr);
    if (valid) assert.deepEqual(batch ? JSON.parse(result.stderr).fixture : JSON.parse(result.stderr), end);
    else assert.match(result.stderr, /Inconsistent (terminal result|stop reason|coverage)|Invalid or already completed request/);
  }
  return { data_dir, site, start, edit, marker, inspect, rejected, replay, config };
}

function expire(t) {
  const { checkDeadline } = TimeBudget.prototype;
  return t.mock.method(TimeBudget.prototype, 'checkDeadline', function () {
    // Expire at request admission, after the attempt has been journaled.
    if (this.store.attempts > 0) this.expire();
    checkDeadline.call(this);
  });
}

// A pre-marker process died between the attempt, P1, P2 and settlement.
// Keep the actual SQLite rows from the collector and vary only the charge.
async function legacy(t, env, cut, elapsed) {
  const clock = expire(t);
  const { appendEvent } = RunStore.prototype;
  const fault = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    const result = await appendEvent.call(this, event, ...args);
    if (event.type === cut) throw new Error('interrupted');
    return result;
  });
  let id;
  await assert.rejects(async () => {
    for await (const e of env.start()) id = e.run_id;
  }, { code: 'STORAGE_ERROR' });
  fault.mock.restore();
  clock.mock.restore();
  env.edit(id, db => {
    assert.equal(JSON.parse(db.prepare('SELECT json FROM events ORDER BY seq DESC LIMIT 1').get().json).type, cut);
    db.exec("DELETE FROM meta WHERE key='run_timeout'");
    db.prepare("UPDATE meta SET value=? WHERE key='elapsed_ms'").run(String(elapsed));
  });
  return id;
}

for (const mode of ['last page', 'next page', 'pause and resume']) {
  test('RF1 short legacy attempt remains exportable after replay: ' + mode, async t => {
    const env = await setup(t, mode === 'last page' ? ['/ok'] : ['/ok', '/query?id=next']);
    const id = await legacy(t, env, 'attempt_result', 2000);
    const { data_dir } = env, pause = new AbortController();
    const events = [];
    for await (const e of resume(id, { data_dir, pause_signal: pause.signal })) {
      events.push(e);
      if (mode === 'pause and resume' && e.type === 'page_result') pause.abort();
    }
    assert.equal(events[1].data.error.stage, 'runtime');
    assert.equal(events[1].data.error.code, 'BUDGET_EXCEEDED');
    assert.equal((await env.inspect(id)).records, mode === 'next page' ? 1 : 0);
    assert.equal(env.marker(id), undefined);
    await env.replay(events, 'resume');
    if (pause.signal.aborted) {
      assert.equal(events.at(-1).data.stop_reason, 'caller_paused');
      events.push(...await Array.fromAsync(resume(id, { data_dir })));
    }
    const end = events.at(-1).data;
    assert.equal(end.stop_reason, 'page_budget');
    assert.ok(end.elapsed_ms >= 2000 && end.elapsed_ms < limit);
    assert.deepEqual(end.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal(end.counts.failed_pages, 1);
    assert.deepEqual(env.site.hits.map(h => h.url), mode === 'last page' ? [] : ['/query?id=next']);
    assert.deepEqual(await readRun(id, { data_dir }), end);
    assert.equal((await env.inspect(id)).run_status, end.status);
  });
}

for (const cut of ['attempt_result', 'page_result']) {
  test('RF1 confirms recovered deadline after ' + cut + ' even without a timer', async t => {
    const env = await setup(t, ['/ok']);
    const id = await legacy(t, env, cut, limit);
    const events = await Array.fromAsync(resume(id, { data_dir: env.data_dir }));
    const end = events.at(-1).data;
    assert.equal(end.stop_reason, 'run_timeout');
    assert.equal(events.some(e => e.type === 'warning'), cut === 'attempt_result');
    assert.equal(env.site.hits.length, 0);
    assert.equal((await env.inspect(id)).run_status, 'failed');
    env.edit(id, db => {
      db.prepare("UPDATE events SET json=json_set(json,'$.data.stop_reason','page_budget') WHERE seq=?").run(end.seq);
      db.exec("UPDATE meta SET value=json_set(value,'$.stop_reason','page_budget') WHERE key='lifecycle'");
    });
    await env.rejected(id);
    assert.equal(env.marker(id), 'true');
  });
}

test('RF1 failed settlement of a recovered deadline leaves the original page resumable', async t => {
  const env = await setup(t, ['/ok']);
  const id = await legacy(t, env, 'page_result', limit);
  env.edit(id, db => db.exec(`CREATE TRIGGER fail BEFORE INSERT ON meta WHEN NEW.key='run_timeout'
    BEGIN SELECT RAISE(ABORT,'write failed'); END`));
  const events = [];
  await assert.rejects(async () => {
    for await (const e of resume(id, { data_dir: env.data_dir })) events.push(e);
  }, { code: 'STORAGE_ERROR' });
  assert.deepEqual(events.map(e => e.type), ['run_resumed']);
  assert.equal(env.marker(id), undefined);
  env.edit(id, db => db.exec('DROP TRIGGER fail'));
  const replay = await Array.fromAsync(resume(id, { data_dir: env.data_dir }));
  assert.equal(replay.at(-1).data.stop_reason, 'run_timeout');
  assert.equal((await env.inspect(id)).run_status, 'failed');
  assert.equal(env.site.hits.length, 0);
});

for (const mode of ['source', 'jobs']) {
  for (const pages of [1, 2]) {
    test(`RF1 Python ${mode} distinguishes page cap ${pages} and suppressed timeout`, async t => {
      const env = await setup(t, ['/ok', '/query?id=next'], { max_pages: pages, max_total_attempts: 1 });
      expire(t);
      const events = await Array.fromAsync(env.start());
      const end = events.at(-1).data, expected = pages === 1 ? 'max_pages' : 'run_timeout';
      assert.equal(end.stop_reason, expected);
      assert.equal(events.some(e => e.type === 'warning'), false);
      await env.replay(events, mode);
      for (const reason of ['page_budget', 'max_total_attempts', pages === 1 ? 'run_timeout' : 'max_pages']) {
        end.stop_reason = reason;
        await env.replay(events, mode, false);
      }
      end.stop_reason = expected;
      end.elapsed_ms--;
      await env.replay(events, mode, false);
    });
  }
}

test('RF1 live page timeout between attempts is durable before settlement', async t => {
  const env = await setup(t, ['/retry-once'], { retry_transient_errors: true, retry_base_ms: 1 });
  const { appendEvent } = RunStore.prototype;
  let timer;
  const { check } = TimeBudget.prototype;
  t.mock.method(TimeBudget.prototype, 'check', function () { timer = this; check.call(this); });
  t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    const value = await appendEvent.call(this, event, ...args);
    if (event.type === 'attempt_result') timer.expire();
    if (event.type === 'page_result') assert.equal(this.meta('run_timeout'), true);
    return value;
  });
  const events = await Array.fromAsync(env.start());
  assert.equal(events.find(e => e.type === 'attempt_result').data.error.code, 'HTTP_ERROR');
  assert.equal(events.find(e => e.type === 'page_result').data.error.stage, 'runtime');
  assert.equal(events.at(-1).data.stop_reason, 'run_timeout');
  await env.replay(events);
  events.at(-1).data.stop_reason = 'page_budget';
  await env.replay(events, 'source', false);
});

for (const cap of ['max_pages', 'max_total_attempts', 'max_attempts_per_request']) {
  test('RF1 even consistent journal copies cannot exceed ' + cap, async t => {
    const env = await setup(t, cap === 'max_pages' ? ['/ok', '/query?id=2', '/query?id=3'] : ['/retry-once'],
      { max_pages: 2, retry_transient_errors: true, retry_base_ms: 1 });
    const events = await Array.fromAsync(env.start());
    const end = events.at(-1).data, id = end.run_id;
    assert.equal(end.counts.attempts, 2);
    assert.equal((await env.inspect(id)).run_status, end.status);
    await env.replay(events);
    env.edit(id, db => {
      const frozen = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='config'").get().value);
      const { source, request, source_adapter } = frozen;
      source.limits[cap] = 1;
      frozen.config_hash = hash({ source, request, source_adapter });
      db.prepare("UPDATE meta SET value=? WHERE key='config'").run(JSON.stringify(frozen));
      db.prepare("UPDATE events SET json=json_set(json,'$.data.config_hash',?) WHERE seq=1").run(frozen.config_hash);
      events[0].data.config_hash = frozen.config_hash;
      env.config.limits[cap] = 1;
    });
    await env.replay(events, 'source', false);
    await env.rejected(id);
  });
}
