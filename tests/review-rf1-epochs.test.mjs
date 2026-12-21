import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const limit = 90000;
async function setup(t, paths = ['/ok']) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-epoch-')), site = await fixture();
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, run_timeout_ms: limit, retry_transient_errors: true, retry_base_ms: 1,
  } });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) };
  const start = options => collect(request, { data_dir, source: config, ...options });
  const path = id => join(data_dir, 'runs', id, 'run.sqlite');
  function edit(id, fn) {
    const db = new DatabaseSync(path(id));
    try { return fn(db); } finally { db.close(); }
  }
  const inspect = id => exportRun(id, { data_dir, format: 'json' });
  const marker = id => edit(id, db => db.prepare("SELECT value FROM meta WHERE key='run_timeout'").get()?.value);
  return { data_dir, site, config, start, path, edit, inspect, marker };
}

// Stop after the selected transaction, before final delivery. Emulate a
// pre-marker writer by keeping only its cumulative reservation.
async function interrupted(t, env, cut, elapsed) {
  const { checkDeadline } = TimeBudget.prototype;
  const clock = t.mock.method(TimeBudget.prototype, 'checkDeadline', function () {
    // Expire at request admission, after the attempt has been journaled.
    if (this.store.attempts > 0) this.expire();
    checkDeadline.call(this);
  });
  const { appendEvent } = RunStore.prototype;
  const stop = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    const result = await appendEvent.call(this, event, ...args);
    if (event.type === cut) throw new Error('interrupted');
    return result;
  });
  let id;
  await assert.rejects(async () => {
    for await (const e of env.start()) id = e.run_id;
  }, { code: 'STORAGE_ERROR' });
  clock.mock.restore();
  stop.mock.restore();
  env.edit(id, db => {
    const last = JSON.parse(db.prepare('SELECT json FROM events ORDER BY seq DESC LIMIT 1').get().json);
    assert.equal(last.type, cut);
    assert.equal(last.data.error.stage, 'runtime');
    db.exec("DELETE FROM meta WHERE key='run_timeout'");
    db.prepare("UPDATE meta SET value=? WHERE key='elapsed_ms'").run(String(elapsed));
  });
  return id;
}

// Move the clock only at teardown. At -0.125 the displayed charge is
// already at the cap. At +1 the pause won before the timer expired.
function settle(t, offset) {
  const { elapsed } = TimeBudget.prototype;
  t.mock.method(TimeBudget.prototype, 'elapsed', function () {
    return this.finished ? limit + offset : elapsed.call(this);
  });
}

for (const offset of [-1, -0.125, 0, 1]) {
  test('RF1 replayed error followed by pause at offset ' + offset, async t => {
    const env = await setup(t), { data_dir } = env;
    const id = await interrupted(t, env, 'attempt_result', 2000);
    settle(t, offset);
    const pause = new AbortController(), stream = [];
    for await (const e of resume(id, { data_dir, pause_signal: pause.signal })) {
      stream.push(e);
      if (e.type === 'page_result') pause.abort();
    }
    assert.deepEqual(stream.map(e => e.type), ['run_resumed', 'page_result', 'run_paused']);
    assert.equal(stream[0].data.elapsed_ms, 2000);
    assert.equal(stream[1].data.error.stage, 'runtime');
    assert.equal(stream[2].data.stop_reason, 'caller_paused');
    assert.equal(stream[2].data.elapsed_ms, offset === -1 ? limit - 1 : limit);
    assert.equal(env.marker(id), undefined);
    const end = (await Array.fromAsync(resume(id, { data_dir }))).at(-1).data;
    assert.equal(end.stop_reason, 'page_budget');
    assert.deepEqual(end.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal(end.counts.attempts, 1);
    assert.equal(env.marker(id), undefined);
    assert.deepEqual(await readRun(id, { data_dir }), end);
    assert.equal((await env.inspect(id)).run_status, 'failed');
    assert.equal(env.site.hits.length, 0);
  });
}

for (const cut of ['commitPage', 'page_result', 'run_finished']) {
  test('RF1 second interruption at ' + cut + ' cannot revive an old deadline', async t => {
    const env = await setup(t), { data_dir } = env;
    const id = await interrupted(t, env, 'attempt_result', 2000);
    settle(t, -0.125);
    const method = cut === 'commitPage' ? cut : 'appendEvent';
    const write = RunStore.prototype[method];
    const stop = t.mock.method(RunStore.prototype, method, async function (...args) {
      if (cut === 'run_finished' && args[0].type === cut) throw new Error('before ending');
      const result = await write.apply(this, args);
      if (cut === 'commitPage' || args[0].type === cut) throw new Error('after commit');
      return result;
    });
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    stop.mock.restore();
    assert.equal((await readRun(id, { data_dir })).elapsed_ms, limit);
    assert.equal(env.marker(id), undefined);
    const events = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(events.filter(e => e.type === 'page_result').length, Number(cut === 'commitPage'));
    assert.equal(events.at(-1).data.stop_reason, 'page_budget');
    assert.equal((await env.inspect(id)).records, 0);
    assert.equal(env.site.hits.length, 0);
  });
}

for (const cut of ['attempt_result', 'page_result']) {
  test('RF1 later reservation does not combine with an earlier ' + cut, async t => {
    const env = await setup(t, ['/ok', '/query?id=next']), { data_dir } = env;
    const id = await interrupted(t, env, cut, 2000);
    settle(t, -0.125);
    const pause = new AbortController();
    for await (const e of resume(id, { data_dir, pause_signal: pause.signal })) {
      if (e.type === 'page_result' && e.data.page_status === 'success') pause.abort();
    }
    assert.equal(pause.signal.aborted, true);
    assert.equal((await readRun(id, { data_dir })).elapsed_ms, limit);
    const end = (await Array.fromAsync(resume(id, { data_dir }))).at(-1).data;
    assert.equal(end.status, 'partial');
    assert.equal(end.stop_reason, 'page_budget');
    assert.equal((await env.inspect(id)).records, 1);
    assert.deepEqual(env.site.hits.map(h => h.url), ['/query?id=next']);
  });

  test('RF1 full legacy charge at ' + cut + ' survives repeated paused recovery', async t => {
    const env = await setup(t), { data_dir } = env;
    const id = await interrupted(t, env, cut, limit);
    for (let i = 0; i < 2; i++) {
      const paused = await Array.fromAsync(resume(id, { data_dir, pause_signal: AbortSignal.abort() }));
      assert.equal(paused.at(-1).data.stop_reason, 'caller_paused');
    }
    const end = (await Array.fromAsync(resume(id, { data_dir }))).at(-1).data;
    assert.equal(end.stop_reason, 'run_timeout');
    assert.equal(env.marker(id), 'true');
    assert.equal((await env.inspect(id)).records, 0);
    assert.equal(env.site.hits.length, 0);
  });
}

test('RF1 a new deadline between retries survives a later replay at the cap', async t => {
  const env = await setup(t, ['/retry-once']), { data_dir } = env;
  const id = (await Array.fromAsync(env.start({ pause_signal: AbortSignal.abort() })))[0].run_id;
  let timer;
  const { check } = TimeBudget.prototype, { appendEvent } = RunStore.prototype;
  t.mock.method(TimeBudget.prototype, 'check', function () { timer = this; check.call(this); });
  const stop = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    if (event.type === 'page_result') throw new Error('after P1');
    const result = await appendEvent.call(this, event, ...args);
    if (event.type === 'attempt_result') timer.expire();
    return result;
  });
  await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
  stop.mock.restore();
  env.edit(id, db => db.exec("DELETE FROM meta WHERE key='run_timeout'"));
  const paused = await Array.fromAsync(resume(id, { data_dir, pause_signal: AbortSignal.abort() }));
  assert.equal(paused[1].type, 'page_result');
  assert.equal(paused[1].data.error.stage, 'runtime');
  const end = (await Array.fromAsync(resume(id, { data_dir }))).at(-1).data;
  assert.equal(end.stop_reason, 'run_timeout');
  assert.equal((await env.inspect(id)).records, 0);
  assert.equal(env.site.hits.length, 1);
});

// Put a recovery boundary into an otherwise consistent journal. Update
// every sequence copy, including last_attempt, to isolate chronology.
async function boundary(t, after, elapsed) {
  const env = await setup(t), { data_dir, config } = env;
  const events = await Array.fromAsync(env.start());
  const id = events[0].run_id, index = events.findIndex(e => e.type === after) + 1;
  const data = { config_hash: events[0].data.config_hash, previous_state: 'running', epoch: randomUUID(), elapsed_ms: elapsed };
  events.splice(index, 0, { ...events[0], type: 'run_resumed', data });
  events.forEach((e, i) => { e.seq = i + 1; });
  const end = events.at(-1).data;
  end.seq = events.length;
  end.elapsed_ms = limit;
  env.edit(id, db => {
    const put = db.prepare('INSERT OR REPLACE INTO events VALUES (?,?)');
    for (const e of events) put.run(e.seq, JSON.stringify(e));
    db.prepare('UPDATE jobs SET last_attempt=?').run(JSON.stringify(events.find(e => e.type === 'attempt_result')));
    db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(end));
    db.prepare("UPDATE meta SET value=? WHERE key='elapsed_ms'").run(String(limit));
  });
  async function replay(withSource = true) {
    const cli = join(data_dir, 'replay.mjs'), file = join(data_dir, 'source.json');
    await writeFile(file, JSON.stringify(config));
    await writeFile(cli, 'for (const e of ' + JSON.stringify(events.slice(index)) + ') console.log(JSON.stringify(e));');
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir, '--run-id', id, ...(withSource ? ['--source', file] : [])],
      { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    return result;
  }
  return { ...env, id, replay };
}

for (const [after, elapsed] of [['run_started', limit], ['attempt_started', 0]]) {
  test('RF1 rejects impossible attempt across resume after ' + after, async t => {
    const env = await boundary(t, after, elapsed);
    const bytes = await readFile(env.path(env.id));
    await assert.rejects(env.inspect(env.id), { code: 'STORAGE_ERROR' });
    const plan = await planCleanup({ data_dir: env.data_dir, run_ids: [env.id], retain_days: 0 });
    assert.equal(plan.entries.find(e => e.run_id === env.id).reason, 'invalid_journal');
    assert.deepEqual(await readFile(env.path(env.id)), bytes);
    assert.equal((await env.replay()).status, 1);
  });
}

test('RF1 Python checks attempt admission against the supplied source on resume', async t => {
  const env = await boundary(t, 'run_started', limit);
  const invalid = await env.replay();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Attempt after run deadline/);
  assert.equal((await env.replay(false)).status, 0);
});

for (const [after, elapsed] of [['run_started', limit - 1], ['attempt_result', limit]]) {
  test('RF1 permits valid recovery after ' + after + ' at ' + elapsed, async t => {
    const env = await boundary(t, after, elapsed);
    assert.equal((await env.inspect(env.id)).records, 1);
    const result = await env.replay();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').length, 1);
  });
}
