import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, collectMany, CollectorError, executeCleanup, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { Admission } from '../dist/core/admission.js';
import { Channel } from '../dist/core/channel.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, paths, limits = {}) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf1-warning-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const job = {
    source: source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 30000, ...limits } }),
    request: { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) },
  };
  return { site, data_dir, job };
}

// Expire after the last backend response, before the stop checkpoint. Keep
// the actual HTTP, admission, warning transaction and journal replay intact.
function expireAtFinish(t) {
  const { finish } = TimeBudget.prototype;
  t.mock.method(TimeBudget.prototype, 'finish', function () {
    finish.call(this);
    this.store.setElapsed(this.limit);
    this.control.abort(new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Deadline reached'));
  });
}

async function interrupt(t, cut) {
  const env = await setup(t, ['/status/429']);
  const { site, data_dir, job } = env, events = [];
  const store = RunStore.prototype, { appendEvent, append, snapshot } = store;
  const { put } = Channel.prototype;
  expireAtFinish(t);
  const fault = () => { throw new CollectorError('STORAGE_ERROR', 'fixture', 'Interrupted ' + cut); };
  if (cut === 'before warning' || cut === 'before pause' || cut === 'after pause') {
    t.mock.method(store, 'appendEvent', async function (event, ...args) {
      if ((cut === 'before warning' && event.type === 'warning') ||
          (cut === 'before pause' && event.type === 'run_paused')) fault();
      const result = await appendEvent.call(this, event, ...args);
      if (cut === 'after pause' && event.type === 'run_paused') fault();
      return result;
    });
  } else if (cut === 'append') {
    t.mock.method(store, 'append', async function (file, event, ...args) {
      if (event.type === 'warning') fault();
      return append.call(this, file, event, ...args);
    });
  } else if (cut === 'delivery') {
    t.mock.method(Channel.prototype, 'put', async function (event, ...args) {
      if (event.type === 'warning') throw new CollectorError('INTERNAL_ERROR', 'output', 'Interrupted delivery');
      return put.call(this, event, ...args);
    });
  } else {
    t.mock.method(store, 'snapshot', async function (file, data) {
      if (data.lifecycle_state === 'paused') fault();
      return snapshot.call(this, file, data);
    });
  }
  await assert.rejects(async () => {
    for await (const event of collect(job.request, { source: job.source, data_dir })) events.push(event);
  }, { code: cut === 'delivery' ? 'INTERNAL_ERROR' : 'STORAGE_ERROR' });
  t.mock.restoreAll();
  const id = events[0].run_id, checkpoint = await readRun(id, { data_dir });
  assert.equal(checkpoint.lifecycle_state, cut === 'after pause' ? 'paused' : 'running');
  assert.equal(checkpoint.elapsed_ms, job.source.limits.run_timeout_ms);
  assert.equal(site.hits.length, 1);
  assert.ok(Date.parse(checkpoint.not_before) > Date.now());
  return { ...env, id, checkpoint };
}

for (const cut of ['before warning', 'append', 'delivery', 'snapshot', 'before pause', 'after pause']) {
  test('RF1 early resume after interruption at ' + cut, async t => {
    const { id, data_dir, site, checkpoint } = await interrupt(t, cut);
    const committed = cut !== 'before warning', errors = committed ? { BUDGET_EXCEEDED: 1 } : {};
    assert.deepEqual(checkpoint.errors, errors);
    for (let i = 1; i <= 2; i++) {
      const events = await Array.fromAsync(resume(id, { data_dir }));
      assert.deepEqual(events.map(e => e.type), ['run_paused']);
      const state = events[0].data;
      assert.equal(state.seq, checkpoint.seq + i);
      assert.equal(state.not_before, checkpoint.not_before);
      assert.equal(state.elapsed_ms, checkpoint.elapsed_ms);
      assert.deepEqual(state.counts, checkpoint.counts);
      assert.deepEqual(state.errors, errors);
      assert.equal(state.coverage, committed ? 'capped' : 'unknown');
      assert.deepEqual(await readRun(id, { data_dir }), state);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).coverage, state.coverage);
    }
    const log = await readFile(join(data_dir, 'runs', id, 'events.jsonl'), 'utf8');
    const rows = log.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(r => r.seq), rows.map((_, i) => i + 1));
    assert.equal(rows.filter(e => e.type === 'warning').length, Number(committed));
    assert.equal(site.hits.length, 1);
  });
}

for (const action of ['pause', 'cancel', 'expire']) {
  test('RF1 interrupted warning followed by ' + action, async t => {
    const { id, data_dir, site, checkpoint } = await interrupt(t, 'snapshot');
    const options = { data_dir };
    if (action === 'expire') t.mock.method(Date, 'now', () => Date.parse(checkpoint.not_before) + 1);
    else options[action === 'pause' ? 'pause_signal' : 'signal'] = AbortSignal.abort();
    const events = await Array.fromAsync(resume(id, options));
    const last = events.at(-1).data;
    assert.deepEqual(events.map(e => e.type), action === 'expire' ? ['run_resumed', 'warning', 'run_finished']
      : [action === 'pause' ? 'run_paused' : 'run_finished']);
    assert.equal(last.stop_reason, { pause: 'caller_paused', cancel: 'caller_cancelled', expire: 'run_timeout' }[action]);
    assert.deepEqual(last.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal(last.coverage, 'capped');
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).run_status, last.status);
    assert.equal(site.hits.length, 1);
  });
}

for (const phase of ['cleanup', 'warning', 'after commit']) {
  test('RF1 shared deadline on failure during ' + phase, async t => {
    const { site, data_dir, job } = await setup(t, ['/status/429']);
    const { limited } = Admission.prototype, { close } = ImpitBackend.prototype, { append } = RunStore.prototype;
    let pool, local, id, injected = false;
    t.mock.method(Admission.prototype, 'limited', function (hosts, until) {
      pool = this; local = until;
      limited.call(this, hosts, until);
    });
    function interruptWrite() {
      injected = true;
      limited.call(pool, job.source.allowed_hosts, local + 90000);
      throw new CollectorError('STORAGE_ERROR', 'fixture', 'Interrupted ' + phase);
    }
    if (phase === 'cleanup') {
      t.mock.method(ImpitBackend.prototype, 'close', async function () {
        await close.call(this);
        if (pool && !injected) interruptWrite();
      });
    } else {
      expireAtFinish(t);
      t.mock.method(RunStore.prototype, 'append', async function (file, event, ...args) {
        if (event.type === (phase === 'warning' ? 'warning' : 'run_paused')) interruptWrite();
        return append.call(this, file, event, ...args);
      });
    }
    await assert.rejects(async () => {
      for await (const { event } of collectMany([job], { data_dir })) id = event.run_id;
    }, { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    assert.ok(injected);
    const state = await readRun(id, { data_dir });
    assert.equal(Date.parse(state.not_before), local + (phase === 'after commit' ? 0 : 90000));
    const events = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(events.map(e => e.type), ['run_paused']);
    assert.equal(events[0].data.not_before, state.not_before);
    await exportRun(id, { data_dir, format: 'json' });
    assert.equal(site.hits.length, 1);
  });
}

async function limitedRun(t, mode) {
  const paths = mode === 'runtime' ? ['/ok'] : ['/ok', '/query?id=next', '/query?id=last'];
  const env = await setup(t, paths, mode === 'pages' ? { max_pages: 2 } : {});
  const { job, data_dir } = env;
  if (mode === 'runtime') expireAtFinish(t);
  const events = (await Array.fromAsync(collectMany([job], { data_dir, limits: { max_total_attempts: 1 } }))).map(x => x.event);
  const end = events.at(-1), warning = events.at(-2), id = end.run_id;
  assert.equal(warning.type, 'warning');
  assert.equal(warning.data.stage, mode === 'runtime' ? 'runtime' : 'batch');
  assert.equal(end.data.stop_reason, { runtime: 'run_timeout', batch: 'max_total_attempts', pages: 'max_pages' }[mode]);
  const path = join(data_dir, 'runs', id, 'run.sqlite');
  const write = () => {
    const db = new DatabaseSync(path);
    try {
      const put = db.prepare('INSERT OR REPLACE INTO events(seq,json) VALUES (?,?)');
      for (const [i, event] of events.entries()) put.run(i + 1, JSON.stringify({ ...event, seq: i + 1 }));
      db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(end.data));
    } finally { db.close(); }
  };
  return { ...env, events, warning, end, id, path, write };
}

const changes = {
  'wrong budget': ({ end }) => { end.data.stop_reason = 'page_budget'; },
  'attempt-specific warning': ({ warning }) => { warning.data.attempt_count = 1; },
  'backend warning': ({ warning }) => { warning.data.backend = 'impit'; },
  'repeated warning': ({ events, warning, end }) => {
    events.splice(-1, 0, structuredClone(warning)); end.data.seq++;
  },
  'warning before page': ({ events }) => {
    // Move only across page_result. Earlier sequence numbers must still
    // agree with the attempt_result stored on the job.
    const [warning] = events.splice(-2, 1);
    assert.equal(events.at(-2).type, 'page_result');
    events.splice(-2, 0, warning);
  },
};
for (const [name, change] of Object.entries(changes)) {
  test('RF1 journal rejects ' + name, async t => {
    const env = await limitedRun(t, 'batch'), { data_dir, id, path } = env;
    await exportRun(id, { data_dir, format: 'json' });
    change(env); env.write();
    const bytes = await readFile(path);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    const selection = { data_dir, run_ids: [id], retain_days: 0 };
    assert.equal((await planCleanup(selection)).entries.find(e => e.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
    assert.deepEqual(await readFile(path), bytes);
  });
}

for (const mode of ['pages', 'runtime']) {
  test('RF1 preserves higher priority ending for ' + mode, async t => {
    const { data_dir, id, end, write } = await limitedRun(t, mode);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).coverage, 'capped');
    end.data.stop_reason = mode === 'runtime' ? 'page_budget' : 'max_total_attempts';
    write();
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  });
}

for (const [name, change] of Object.entries({
  ...changes,
  'missing warning count': ({ end }) => { end.data.errors = {}; },
  'inflated warning count': ({ end }) => { end.data.errors.BUDGET_EXCEEDED = 2; },
  'invented extra error': ({ end }) => { end.data.errors.HTTP_ERROR = 1; },
})) {
  test('RF1 Python checks ' + name, async t => {
    const env = await limitedRun(t, 'batch'), { data_dir, job, events } = env;
    const cli = join(data_dir, 'replay.mjs'), file = join(data_dir, 'jobs.json');
    await writeFile(file, JSON.stringify({ jobs: [job], limits: { max_total_attempts: 1 } }));
    async function replay() {
      const lines = events.map((event, index) => ({ source_id: 'fixture', event: { ...event, seq: index + 1 } }));
      await writeFile(cli, 'for(const e of ' + JSON.stringify(lines) + ')console.log(JSON.stringify(e));process.exitCode=3');
      const result = spawnSync('python3', ['examples/python-consumer.py', '--cli', cli,
        '--jobs', file, '--data-dir', data_dir], { encoding: 'utf8', timeout: 10000 });
      assert.ifError(result.error);
      return result;
    }
    const valid = await replay();
    assert.equal(valid.status, 3, valid.stderr);
    assert.deepEqual(JSON.parse(valid.stderr).fixture, env.end.data);
    change(env);
    const invalid = await replay();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /RuntimeError: (Inconsistent (stop reason|error counts)|Invalid run warning|Unexpected event after run warning)/);
  });
}
