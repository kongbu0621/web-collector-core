import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collectMany, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { Admission } from '../dist/core/admission.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const elapsed = new Date(1).toISOString();
const future = () => new Date(Date.now() + 60000).toISOString();

async function setup(t, { mode = 'auto', retry = true, backends = ['impit'], status = 200, pause = false } = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 's54-eligibility-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const stop = new AbortController();
  let hits = 0;
  const site = createServer((_req, res) => {
    if (++hits === 1 && pause) stop.abort();
    res.writeHead(status, { 'content-type': 'text/html' }).end('<h1>OK</h1>');
  });
  await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    site.closeAllConnections();
    return new Promise(resolve => site.close(resolve));
  });
  const job = {
    source: source({ mode, allowed_backends: backends, respect_robots_txt: false, limits: {
      min_interval_ms: 0, retry_transient_errors: retry, retry_base_ms: 60000, max_retry_delay_ms: 60000,
      run_timeout_ms: 10000, http_timeout_ms: 5000, max_attempts_per_request: 2,
    } }),
    request: { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:' + site.address().port + '/item'] },
  };
  const events = [];
  async function run() {
    for await (const { event } of collectMany([job], { data_dir, pause_signal: stop.signal, signal: t.signal }))
      events.push(event);
    assert.deepEqual(await readRun(id(), { data_dir }), events.at(-1).data);
    return events.find(e => e.type === 'attempt_result').data;
  }
  const id = () => events[0].run_id;
  const file = run_id => join(data_dir, 'runs', run_id, 'run.sqlite');
  function change(value, copy = 'both', run_id = id()) {
    const db = new DatabaseSync(file(run_id));
    try {
      db.exec('BEGIN');
      const row = db.prepare("SELECT json FROM events WHERE json_extract(json,'$.type')='attempt_result' ORDER BY seq LIMIT 1").get();
      const event = JSON.parse(row.json);
      event.data.not_before = value;
      const json = JSON.stringify(event);
      if (copy !== 'job') assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(json, event.seq).changes, 1);
      if (copy !== 'event') assert.equal(db.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(json, event.data.request_id).changes, 1);
      db.exec('COMMIT');
    } finally { db.close(); }
  }
  return { data_dir, events, job, id, file: () => file(id()), run, change, hits: () => hits };
}

for (const mode of ['http', 'auto']) for (const when of ['none', 'elapsed', 'future']) {
  test('S5.4 paused attempt has no request backoff / ' + mode + ' ' + when, async t => {
    const ctx = await setup(t, { mode, pause: true });
    const { data_dir, id, events } = ctx;
    const result = await ctx.run();
    assert.equal(result.error.code, 'PAUSED');
    assert.equal(result.not_before, null);
    assert.equal(events.at(-1).type, 'run_paused');
    assert.equal(ctx.hits(), 1);
    if (when === 'none') {
      const end = (await Array.fromAsync(resume(id(), { data_dir }))).at(-1).data;
      assert.equal(end.status, 'success');
      assert.equal(end.counts.attempts, 2);
      assert.equal((await exportRun(id(), { data_dir, format: 'json' })).records, 1);
      assert.equal(ctx.hits(), 2);
      return;
    }
    ctx.change(when === 'elapsed' ? elapsed : future());
    const bytes = await readFile(ctx.file());
    await assert.rejects(readRun(id(), { data_dir }), storage);
    await assert.rejects(exportRun(id(), { data_dir, format: 'json' }), storage);
    await assert.rejects(resume(id(), { data_dir }).next(), storage);
    assert.deepEqual(await readFile(ctx.file()), bytes);
    assert.equal(ctx.hits(), 1);
  });
}

for (const [name, options, code] of [
  ['retry disabled', { status: 503, retry: false }, 'HTTP_ERROR'],
  ['permanent', { status: 404 }, 'HTTP_ERROR'],
  ['switch backend', { backends: ['chromium', 'impit'] }, 'CAPABILITY_UNAVAILABLE'],
]) {
  test('S5.4 reject unexpected deadline before result commit / ' + name, async t => {
    const ctx = await setup(t, options);
    const { appendEvent } = RunStore.prototype;
    let receipt, original;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, progress, ...rest) {
      if (event.type === 'attempt_result' && !receipt) {
        receipt = progress;
        original = structuredClone(event.data);
        event.data.not_before = elapsed;
      }
      return appendEvent.call(this, event, progress, ...rest);
    });
    await assert.rejects(ctx.run(), storage);
    assert.equal(original.error.code, code);
    assert.equal(original.not_before, null);
    assert.equal(receipt.committed, false);
    assert.equal(receipt.accepted, false);
    assert.deepEqual(ctx.events.map(e => e.type), ['run_started', 'attempt_started']);
    assert.equal(ctx.hits(), options.backends ? 0 : 1);
  });

  test('S5.4 protect history with unexpected deadline / ' + name, async t => {
    const ctx = await setup(t, options);
    const { data_dir, id } = ctx;
    const result = await ctx.run();
    assert.equal(result.error.code, code);
    assert.equal(result.not_before, null);
    const end = ctx.events.at(-1).data;
    assert.equal((await exportRun(id(), { data_dir, format: 'json' })).records, options.backends ? 1 : 0);
    ctx.change(future(), options.backends ? 'event' : 'both');
    await assert.rejects(readRun(id(), { data_dir }), storage);
    await assert.rejects(exportRun(id(), { data_dir, format: 'json' }), storage);
    const plan = await planCleanup({ data_dir, run_ids: [id()], retain_days: 0 });
    assert.equal(plan.entries.find(e => e.run_id === end.run_id).reason, 'invalid_journal');
  });
}

// Mutate after a durable result, before the scheduler reads it. Fail fast
// if a bogus deadline enters the timer, even when no request is dispatched.
for (const copy of ['job', 'event', 'both']) {
  test('S5.4 check retry journal before sleeping / ' + copy, async t => {
    const ctx = await setup(t, copy === 'both' ? { backends: ['chromium', 'impit'] } : { status: 503 });
    const { appendEvent } = RunStore.prototype, { wait } = Admission.prototype;
    let changed = false, waited = false;
    t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...rest) {
      const result = await appendEvent.call(this, event, ...rest);
      if (event.type === 'attempt_result' && !changed) {
        ctx.change(new Date(Date.now() + 120000).toISOString(), copy, event.run_id);
        changed = true;
      }
      return result;
    });
    t.mock.method(Admission.prototype, 'wait', function (...args) {
      if (args[3] === 'retry') { waited = true; throw new Error('Unexpected backoff'); }
      return wait.apply(this, args);
    });
    await assert.rejects(ctx.run(), storage);
    assert.ok(changed);
    assert.equal(waited, false);
    assert.equal(ctx.hits(), copy === 'both' ? 0 : 1);
    assert.equal(ctx.events.at(-1).type, 'attempt_result');
  });
}

async function replay(ctx, rows, kind, expected) {
  const { data_dir, job } = ctx;
  const input = join(data_dir, 'input.json'), cli = join(data_dir, 'replay.mjs');
  const source_id = job.source.source_id;
  const batch = kind === 'batch';
  const stream = batch ? rows.map(event => ({ source_id, event })) : rows;
  const summary = rows.at(-1).data;
  const exit = summary.status === null ? 5 : 4;
  await writeFile(input, JSON.stringify(batch ? { jobs: [job] } : job.source));
  await writeFile(cli, 'for (const row of ' + JSON.stringify(stream) + ') console.log(JSON.stringify(row));process.exitCode=' + exit);
  const args = kind === 'resume' ? ['--run-id', summary.run_id] : [batch ? '--jobs' : '--source', input];
  const p = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['examples/python-consumer.py', '--data-dir', data_dir, '--cli', cli, ...args], { encoding: 'utf8', timeout: 15000 });
  assert.ifError(p.error);
  assert.equal(p.status, expected ? 1 : exit, p.stderr);
  if (expected) assert.match(p.stderr, expected);
  else assert.deepEqual(JSON.parse(p.stderr), batch ? { [source_id]: summary } : summary);
  assert.equal(p.stdout, '');
}

for (const kind of ['source', 'batch']) for (const [name, options] of [
  ['paused', { pause: true }], ['disabled', { status: 503, retry: false }],
  ['default', { status: 503, retry: false }], ['permanent', { status: 404 }],
]) {
  test('S5.4 Python forbids ineligible backoff / ' + kind + ' ' + name, async t => {
    const ctx = await setup(t, options);
    if (name === 'default') delete ctx.job.source.limits.retry_transient_errors;
    const result = await ctx.run();
    assert.equal(result.not_before, null);
    await replay(ctx, ctx.events, kind);
    result.not_before = elapsed;
    await replay(ctx, ctx.events, kind, /Unexpected retry deadline/);
  });
}

for (const retry of [false, true]) {
  test('S5.4 Python resume by ID accepts either transient policy / ' + retry, async t => {
    const ctx = await setup(t, { pause: true, status: 503, retry });
    await ctx.run();
    const rows = await Array.fromAsync(resume(ctx.id(), { data_dir: ctx.data_dir }));
    const result = rows.find(e => e.type === 'attempt_result').data;
    assert.equal(result.error.code, 'HTTP_ERROR');
    assert.equal(result.not_before !== null, retry);
    await replay(ctx, rows, 'resume');
    result.not_before = new Date(0).toISOString();
    await replay(ctx, rows, 'resume', /Invalid retry deadline/);
  });
}
