import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-startup-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
  const config = source({ respect_robots_txt: false, limits: { run_timeout_ms: 20, min_interval_ms: 0 } });
  return { data_dir, site, request, config };
}

function stall(t, phase) {
  // SQLite operations are synchronous. A callback from the timer queue cannot
  // enforce the deadline while the initial read or reservation is blocked.
  const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  if (phase === 'read') {
    const { get } = Object.getOwnPropertyDescriptor(RunStore.prototype, 'elapsed');
    return t.mock.getter(RunStore.prototype, 'elapsed', function () {
      wait();
      return get.call(this);
    });
  }
  const { setElapsed } = RunStore.prototype;
  return t.mock.method(RunStore.prototype, 'setElapsed', function (...args) {
    setElapsed.apply(this, args);
    wait();
  }, { times: 1 });
}

for (const start of ['collect', 'resume']) {
  for (const phase of ['read', 'write']) {
    test(`RF1 ${start} expires during initial ${phase} before session startup`, async t => {
      const { data_dir, site, request, config } = await setup(t);
      const pause = new AbortController(), options = { data_dir, pause_signal: pause.signal };
      let id;
      if (start === 'resume') {
        const first = await Array.fromAsync(collect(request, { data_dir, source: config, pause_signal: AbortSignal.abort() }));
        id = first.at(-1).run_id;
      }
      const session = t.mock.method(SessionStore.prototype, 'open');
      const slow = stall(t, phase);
      const stream = id ? resume(id, options) : collect(request, { ...options, source: config });
      const seen = [];
      for await (const event of stream) {
        id = event.run_id;
        seen.push(event.type);
        if (event.type !== 'warning') continue;
        assert.equal(event.data.stage, 'runtime');
        if (start === 'resume') break;
        pause.abort();
      }
      slow.mock.restore();
      assert.equal(session.mock.callCount(), 0);
      assert.deepEqual(seen, start === 'resume' ? ['run_resumed', 'warning'] : ['run_started', 'warning', 'run_finished']);
      const state = await readRun(id, { data_dir });
      assert.equal(state.stop_reason, 'run_timeout');
      assert.equal(state.status, 'failed');
      assert.equal(state.elapsed_ms, config.limits.run_timeout_ms);
      assert.equal(state.counts.attempts, 0);
      assert.equal(state.counts.pending_pages, 1);
      assert.deepEqual(state.errors, { BUDGET_EXCEEDED: 1 });
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
      assert.equal(site.hits.length, 0);
    });
  }
}

test('RF1 the timer uses only the remainder after the first reservation', t => {
  let now = 0, delay;
  t.mock.method(performance, 'now', () => now);
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { delay = ms; return schedule(fn, ms); });
  const budget = new TimeBudget({ elapsed: 100, setElapsed() { now = 200.75; } }, 1000);
  try { assert.equal(delay, 700); } finally { budget.finish(); }
});

for (const offset of [-0.01, 0, 0.01]) {
  test(`RF1 request reservation crossing the deadline by ${offset} ms`, t => {
    let now = 0, writes = 0;
    const charges = [];
    t.mock.method(performance, 'now', () => now);
    const budget = new TimeBudget({ elapsed: 200, setElapsed(ms, timedOut = false) {
      if (++writes === 2) now = 800 + offset;
      charges.push([ms, timedOut]);
    } }, 1000);
    try {
      if (offset < 0) budget.check();
      else assert.throws(() => budget.check(), { code: 'BUDGET_EXCEEDED', stage: 'runtime' });
    } finally { budget.finish(); budget.finish(); }
    assert.equal(charges.length, 3);
    assert.deepEqual(charges.at(-1), [1000, offset >= 0]);
  });
}

async function checkpoint(t, cut, phase = 'write') {
  const env = await setup(t);
  const { data_dir, request, config } = env;
  const { appendEvent } = RunStore.prototype;
  const fault = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    if (event.type === cut) throw new Error('interrupt before ' + cut);
    return appendEvent.call(this, event, ...args);
  });
  const slow = stall(t, phase), events = [];
  const start = async () => {
    for await (const e of collect(request, { data_dir, source: config })) events.push(e);
  };
  if (cut) await assert.rejects(start(), { code: 'STORAGE_ERROR' });
  else await start();
  slow.mock.restore();
  fault.mock.restore();
  const id = events[0].run_id, path = join(data_dir, 'runs', id, 'run.sqlite');
  const edit = fn => {
    const db = new DatabaseSync(path);
    try { fn(db); } finally { db.close(); }
  };
  return { ...env, id, events, path, edit };
}

for (const cut of ['warning', 'run_finished']) {
  test('RF1 initial expiry survives interruption before ' + cut, async t => {
    const { data_dir, id, edit, site } = await checkpoint(t, cut, 'read');
    edit(db => assert.equal(db.prepare("SELECT value FROM meta WHERE key='run_timeout'").get()?.value, 'true'));
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
    const events = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(events.map(e => e.type), ['run_resumed', 'warning', 'run_finished']);
    assert.equal(events.at(-1).data.stop_reason, 'run_timeout');
    assert.equal(site.hits.length, 0);
  });
}

for (const [field, value] of [['stage', 'batch'], ['code', 'INTERNAL_ERROR']]) {
  test('RF1 rejects conflicting warning ' + field + ' before resume or export', async t => {
    const { data_dir, id, edit, site, path } = await checkpoint(t, 'run_finished');
    edit(db => db.prepare("UPDATE events SET json=json_set(json,?,?) WHERE json_extract(json,'$.type')='warning'")
      .run('$.data.' + field, value));
    const original = await readFile(path);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    assert.deepEqual(await readFile(path), original);
    assert.equal(site.hits.length, 0);
  });
}

test('RF1 a committed timeout without a warning or page budget error is protected', async t => {
  const { data_dir, id, edit, events } = await checkpoint(t);
  const end = events.at(-1);
  assert.equal(end.data.stop_reason, 'run_timeout');
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
  end.seq--;
  Object.assign(end.data, { seq: end.seq, errors: {}, coverage: 'unknown' });
  edit(db => {
    db.prepare('DELETE FROM events WHERE seq>=?').run(end.seq);
    db.prepare('INSERT INTO events(seq,json) VALUES (?,?)').run(end.seq, JSON.stringify(end));
    db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(end.data));
  });
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  const preview = await planCleanup({ data_dir, run_ids: [id], retain_days: 0 });
  assert.equal(preview.entries.find(e => e.run_id === id).reason, 'invalid_journal');
});

test('RF1 Python rejects page_budget and max_total_attempts for a runtime warning', async t => {
  const { data_dir, config, events } = await checkpoint(t);
  const cli = join(data_dir, 'replay.mjs'), file = join(data_dir, 'source.json');
  await writeFile(file, JSON.stringify(config));
  for (const reason of ['run_timeout', 'page_budget', 'max_total_attempts']) {
    events.at(-1).data.stop_reason = reason;
    await writeFile(cli, 'for(const e of ' + JSON.stringify(events) + ')console.log(JSON.stringify(e));process.exitCode=4');
    const result = spawnSync('python3', ['examples/python-consumer.py', '--cli', cli, '--source', file, '--data-dir', data_dir],
      { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, reason === 'run_timeout' ? 4 : 1, result.stderr);
    if (result.status === 1) assert.match(result.stderr, /Inconsistent stop reason/);
  }
});
