import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, readRun, exportRun, planCleanup, executeCleanup } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, paths = ['/ok', '/query?id=next']) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf0-clocks-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: paths.map(p => site.base + p) };
  const start = pause_signal => collect(request, { data_dir, source: config, pause_signal });
  return { site, data_dir, config, start };
}

function edit(env, change) {
  const db = new DatabaseSync(join(env.data_dir, 'runs', env.id, 'run.sqlite'));
  try { db.exec('BEGIN'); change(db); db.exec('COMMIT'); }
  finally { db.close(); }
}

async function cut(t, stream, type, after) {
  const append = RunStore.prototype.appendEvent;
  let observed;
  const mock = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    if (event.type !== type) return append.call(this, event, ...args);
    observed = event;
    if (after) await append.call(this, event, ...args);
    throw new Error('interrupted ' + type);
  });
  try { await assert.rejects(Array.fromAsync(stream), { code: 'STORAGE_ERROR' }); }
  finally { mock.mock.restore(); }
  assert.ok(observed);
  return observed;
}

async function paused(t) {
  const env = await setup(t), pause = new AbortController();
  let last;
  for await (const e of env.start(pause.signal)) {
    last = e;
    if (e.type === 'page_result') pause.abort();
  }
  assert.equal(last.type, 'run_paused');
  assert.equal(last.data.counts.network_requests, 1);
  assert.equal(last.data.counts.pending_pages, 1);
  assert.ok(last.data.elapsed_ms > 0);
  return { ...env, id: last.run_id, checkpoint: last.data };
}

async function interrupted(t) {
  const env = await paused(t);
  const boundary = await cut(t, resume(env.id, { data_dir: env.data_dir }), 'run_resumed', true);
  assert.equal(boundary.data.elapsed_ms, env.checkpoint.elapsed_ms);
  assert.equal((await readRun(env.id, { data_dir: env.data_dir })).lifecycle_state, 'running');
  return env;
}

async function limited(t) {
  const env = await setup(t, ['/status/429']);
  // The HTTP backend has saved the deadline, but there is no attempt_result
  // or pause summary yet to reconstruct it from.
  const result = await cut(t, env.start(), 'attempt_result', false);
  assert.equal(result.data.error.code, 'RATE_LIMITED');
  env.id = result.run_id;
  const state = await readRun(env.id, { data_dir: env.data_dir });
  assert.equal(state.lifecycle_state, 'running');
  assert.equal(state.not_before, result.data.not_before);
  assert.ok(Date.parse(state.not_before) > Date.now());
  return { ...env, checkpoint: state };
}

async function reject(env, terminal = false) {
  const { id, site, data_dir } = env, dir = join(data_dir, 'runs', id);
  const files = () => Promise.all(['run.sqlite', 'records.jsonl', 'events.jsonl', 'state.json'].map(f => readFile(join(dir, f))));
  const before = await files(), hits = site.hits.length;
  if (terminal) {
    const opts = { data_dir, run_ids: [id], retain_days: 0 };
    assert.equal((await planCleanup(opts)).entries.find(e => e.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(opts)).totals.deleted_runs, 0);
  } else {
    const delivered = [];
    await assert.rejects(async () => {
      for await (const e of resume(id, { data_dir })) delivered.push(e);
    }, { code: 'STORAGE_ERROR' });
    assert.deepEqual(delivered, []);
  }
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  assert.ok(!(await readdir(data_dir)).includes('exports'));
  assert.deepEqual(await files(), before);
  assert.equal(site.hits.length, hits);
}

for (const key of ['elapsed_ms', 'network_requests', 'paused_ms', 'not_before']) {
  for (const value of ['missing', 'null']) {
    test('RF0 never defaults ' + value + ' ' + key + ' to zero', async t => {
      const env = await setup(t, ['/ok']);
      env.id = (await cut(t, env.start(), 'run_started', true)).run_id;
      edit(env, db => {
        const sql = value === 'missing' ? 'DELETE FROM meta WHERE key=?' : "UPDATE meta SET value='null' WHERE key=?";
        assert.equal(db.prepare(sql).run(key).changes, 1);
      });
      await reject(env);
    });
  }
}

for (const value of ['missing', 'null', '-1', '0.5', '"0"']) {
  test('RF0 an interrupted HTTP 429 cannot lose its cooldown to ' + value, async t => {
    const env = await limited(t);
    edit(env, db => {
      if (value === 'missing') db.exec("DELETE FROM meta WHERE key='not_before'");
      else db.prepare("UPDATE meta SET value=? WHERE key='not_before'").run(value);
    });
    await reject(env);
  });
}

test('RF0 repeated cooldown resumes preserve the original reservation and avoid requests', async t => {
  const env = await limited(t);
  for (const cancel of [false, false, true]) {
    const rows = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir, signal: cancel ? AbortSignal.abort() : undefined }));
    assert.deepEqual(rows.map(e => e.type), [cancel ? 'run_finished' : 'run_paused']);
    const state = rows[0].data;
    assert.equal(state.status, cancel ? 'cancelled' : null);
    assert.equal(state.not_before, env.checkpoint.not_before);
    assert.equal(state.elapsed_ms, env.checkpoint.elapsed_ms);
    assert.equal(state.counts.network_requests, 1);
    assert.equal(env.site.hits.length, 1);
    assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, 0);
  }
});

for (const [name, sql] of [
  ['elapsed time already announced', "UPDATE meta SET value='0' WHERE key='elapsed_ms'"],
  ['consumed request count', "UPDATE meta SET value='0' WHERE key='network_requests'"],
  ['elapsed time beyond the frozen limit', "UPDATE meta SET value='99999999' WHERE key='elapsed_ms'"]
]) {
  test('RF0 running snapshot contradicts ' + name + ' after resume', async t => {
    const env = await interrupted(t);
    edit(env, db => db.exec(sql));
    await reject(env);
  });
}

test('RF0 an interrupted resume keeps the previous budget and continues only the pending page', async t => {
  const env = await interrupted(t), rows = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
  assert.equal(rows[0].data.previous_state, 'running');
  assert.equal(rows[0].data.elapsed_ms, env.checkpoint.elapsed_ms);
  assert.equal(rows.at(-1).data.status, 'success');
  assert.equal(rows.at(-1).data.counts.network_requests, 2);
  assert.deepEqual(env.site.hits.map(h => h.url), ['/ok', '/query?id=next']);
  assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, 2);
});

for (const field of ['elapsed_ms', 'counts.network_requests']) {
  test('RF0 a final summary cannot roll back the earlier ' + field, async t => {
    const env = await paused(t);
    const rows = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    assert.equal(rows.at(-1).data.status, 'success');
    // Keep all three current copies consistent. Only the earlier checkpoint
    // proves that this value is impossible.
    edit(env, db => {
      db.prepare("UPDATE meta SET value='0' WHERE key=?").run(field.split('.').at(-1));
      db.prepare("UPDATE meta SET value=json_set(value,?,0) WHERE key='lifecycle'").run('$.' + field);
      db.prepare('UPDATE events SET json=json_set(json,?,0) WHERE seq=?').run('$.data.' + field, rows.at(-1).seq);
    });
    await reject(env, true);
  });
}

for (const field of ['elapsed_ms', 'counts.network_requests', 'not_before']) {
  test('RF0 a repeated cooldown cannot increase ' + field, async t => {
    const env = await setup(t, ['/status/429']);
    const first = (await Array.fromAsync(env.start())).at(-1);
    assert.equal(first.type, 'run_paused');
    env.id = first.run_id;
    const [second] = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    assert.equal(second.type, 'run_paused');
    edit(env, db => {
      const value = field === 'not_before' ? new Date(Date.parse(second.data.not_before) + 1000).toISOString() :
        (field === 'elapsed_ms' ? second.data.elapsed_ms : second.data.counts.network_requests) + 1;
      const saved = field === 'not_before' ? Date.parse(value) : value;
      db.prepare('UPDATE meta SET value=? WHERE key=?').run(String(saved), field.split('.').at(-1));
      db.prepare("UPDATE meta SET value=json_set(value,?,?) WHERE key='lifecycle'").run('$.' + field, value);
      db.prepare('UPDATE events SET json=json_set(json,?,?) WHERE seq=?').run('$.data.' + field, value, second.seq);
    });
    await reject(env);
  });
}

test('RF0 an interrupted reservation exactly at the limit cannot buy another request', async t => {
  const env = await interrupted(t);
  const limit = env.config.limits.run_timeout_ms;
  edit(env, db => db.prepare("UPDATE meta SET value=? WHERE key='elapsed_ms'").run(String(limit)));
  const events = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
  assert.equal(events[0].data.elapsed_ms, limit);
  const state = events.at(-1).data;
  assert.equal(state.elapsed_ms, limit);
  assert.equal(state.status, 'partial');
  assert.equal(state.stop_reason, 'run_timeout');
  assert.equal(env.site.hits.length, 1);
  assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, 1);
});

test('RF0 a second resume from running cannot rewind a prior resume', async t => {
  const env = await interrupted(t);
  const next = await cut(t, resume(env.id, { data_dir: env.data_dir }), 'run_resumed', true);
  assert.equal(next.data.previous_state, 'running');
  edit(env, db => db.prepare("UPDATE events SET json=json_set(json,'$.data.elapsed_ms',0) WHERE seq=?").run(next.seq));
  await reject(env);
});

for (const field of ['resume', 'elapsed_ms', 'paused_ms']) {
  test('RF0 Python validates cumulative time at ' + field, async t => {
    const env = await paused(t);
    const events = await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    const cli = join(env.data_dir, 'events.mjs');
    const run = async () => {
      await writeFile(cli, 'for(const e of ' + JSON.stringify(events) + ') console.log(JSON.stringify(e));');
      const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
        ['examples/python-consumer.py', '--cli', cli, '--run-id', env.id, '--data-dir', env.data_dir],
        { encoding: 'utf8', timeout: 10000 });
      assert.ifError(result.error);
      return result;
    };
    assert.equal((await run()).status, 0);
    const values = field === 'elapsed_ms' ? [0, -1, true, 0.5] : [-1, true, 0.5];
    for (const time of values) {
      if (field === 'resume') events[0].data.elapsed_ms = time;
      else events.at(-1).data[field] = time;
      const result = await run();
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Invalid cumulative time/);
      if (field === 'resume') assert.equal(result.stdout, '');
    }
  });
}
