import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectMany, CollectorError, executeCleanup, exportRun, hash, planCleanup, readRun, resume, validateConfig } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const epoch = new Date(0).toISOString();
const elapsed = new Date(1).toISOString();

async function setup(t, mode = 'auto', limits = {}, allowed_backends = ['impit']) {
  const data_dir = await mkdtemp(join(tmpdir(), 'batch-retry-journal-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const job = {
    source: source({ mode, allowed_backends, respect_robots_txt: false, limits: {
      min_interval_ms: 0, retry_transient_errors: true, retry_base_ms: 60000, max_retry_delay_ms: 60000,
      http_timeout_ms: 5000, run_timeout_ms: 15000, ...limits,
    } }),
    request: { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/retry-once'] },
  };
  const events = [];
  const id = () => events[0].run_id;
  const file = () => join(data_dir, 'runs', id(), 'run.sqlite');
  async function run(pause = false) {
    const stop = new AbortController();
    const input = collectMany([job], { data_dir, pause_signal: stop.signal, signal: t.signal,
      limits: { max_total_attempts: pause ? 1 : 2 } });
    for await (const { event } of input) {
      events.push(event);
      if (pause && event.type === 'attempt_result') stop.abort();
    }
    if (pause) {
      assert.equal(events.at(-1).type, 'run_paused');
      const result = events.find(e => e.type === 'attempt_result');
      assert.equal(result.data.error.code, 'HTTP_ERROR');
      assert.ok(Date.parse(result.data.not_before) > Date.now());
      assert.equal(events.at(-1).data.not_before, null);
    }
  }
  function change(value, copy = 'both') {
    const db = new DatabaseSync(file());
    try {
      // Batch delivery can lag the writer. Read the committed event itself.
      const result = JSON.parse(db.prepare("SELECT json FROM events WHERE json_extract(json,'$.type')='attempt_result' ORDER BY seq LIMIT 1").get().json);
      if (copy === 'deleted') {
        assert.equal(db.prepare('UPDATE jobs SET last_attempt=NULL WHERE id=?').run(result.data.request_id).changes, 1);
        return;
      }
      result.data.not_before = value;
      const json = JSON.stringify(result);
      if (copy !== 'job') assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(json, result.seq).changes, 1);
      if (copy !== 'event') assert.equal(db.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(json, result.data.request_id).changes, 1);
    } finally { db.close(); }
  }
  return { data_dir, site, job, events, id, file, run, change };
}

for (const [mode, backends] of [
  ['http', ['impit']], ['auto', ['impit']], ['auto', ['impit', 'chromium']],
]) for (const [kind, value] of [['absent', null], ['epoch', epoch], ['negative', new Date(-1).toISOString()]]) {
  test('S5.4 paused retry refuses ' + kind + ' deadline / ' + mode + ' ' + backends.join(' '), async t => {
    const { run, id, data_dir, file, events, site, change } = await setup(t, mode, {}, backends);
    await run(true);
    assert.deepEqual(await readRun(id(), { data_dir }), events.at(-1).data);
    change(value);
    const bytes = await readFile(file());
    await assert.rejects(readRun(id(), { data_dir }), storage);
    await assert.rejects(exportRun(id(), { data_dir, format: 'json' }), storage);
    await assert.rejects(resume(id(), { data_dir }).next(), storage);
    assert.deepEqual(await readFile(file()), bytes);
    assert.deepEqual(site.hits.map(h => h.url), ['/retry-once']);
  });
}

for (const mode of ['http', 'auto']) {
  test('S5.4 elapsed ' + mode + ' retry deadline remains local to the request', async t => {
    const { run, id, data_dir, change, site } = await setup(t, mode);
    await run(true);
    change(elapsed);
    assert.equal((await readRun(id(), { data_dir })).not_before, null);
    const end = (await Array.fromAsync(resume(id(), { data_dir }))).at(-1).data;
    assert.equal(end.status, 'success');
    assert.equal(end.counts.attempts, 2);
    assert.equal((await exportRun(id(), { data_dir, format: 'json' })).records, 1);
    assert.equal(site.hits.length, 2);
  });
}

for (const restart of [false, true]) {
  test('S5.4 verify replaced auto retry before cleanup / resume ' + restart, async t => {
    const ctx = await setup(t, 'auto', { retry_base_ms: restart ? 60000 : 1 });
    const { data_dir, id, site } = ctx;
    await ctx.run(restart);
    if (restart) {
      ctx.change(elapsed);
      ctx.events.push(...await Array.fromAsync(resume(id(), { data_dir })));
    }
    const end = ctx.events.at(-1).data;
    assert.equal(end.status, 'success');
    assert.deepEqual(await readRun(id(), { data_dir }), end);
    assert.equal((await exportRun(id(), { data_dir, format: 'json' })).records, 1);
    ctx.change(null, 'event');
    const bytes = await readFile(ctx.file());
    // Summary reads follow a contiguous retry chain, full replay crosses epochs.
    if (restart) assert.deepEqual(await readRun(id(), { data_dir }), end);
    else await assert.rejects(readRun(id(), { data_dir }), storage);
    await assert.rejects(exportRun(id(), { data_dir, format: 'json' }), storage);
    const selection = { data_dir, run_ids: [id()], retain_days: 0 };
    const entry = (await planCleanup(selection)).entries.find(e => e.run_id === id());
    assert.equal(entry.decision, 'protected');
    assert.equal(entry.reason, 'invalid_journal');
    assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
    assert.deepEqual(await readFile(ctx.file()), bytes);
    assert.equal(site.hits.length, 2);
  });
}

// Change the previous result after the wait, just before a new start would
// clear last_attempt. The admission transaction must roll back its insert.
for (const restart of [false, true]) for (const copy of ['event', 'job', 'both', 'deleted', 'postponed']) {
  test('S5.4 verify retry at admission / ' + copy + ' resume ' + restart, async t => {
    const ctx = await setup(t, 'auto', { retry_base_ms: restart ? 60000 : 1 });
    if (restart) {
      await ctx.run(true);
      ctx.change(elapsed);
    }
    const { appendEvent } = RunStore.prototype;
    let receipt;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, progress, ...rest) {
      if (event.type === 'attempt_started' && event.data.attempt_count === 2) {
        // Even a valid past timestamp must agree in both copies.
        if (copy === 'postponed') ctx.change(new Date(Date.now() + 60000).toISOString());
        else ctx.change(copy === 'both' ? null : new Date(2).toISOString(), copy);
        receipt = progress;
      }
      return appendEvent.call(this, event, progress, ...rest);
    });
    await assert.rejects(restart ? Array.fromAsync(resume(ctx.id(), { data_dir: ctx.data_dir })) : ctx.run(), storage);
    assert.equal(receipt.committed, false);
    assert.equal(receipt.accepted, false);
    assert.equal(ctx.site.hits.length, 1);
    const db = new DatabaseSync(ctx.file(), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT MAX(seq) AS seq FROM events').get().seq, receipt.seq - 1);
      const job = db.prepare('SELECT attempts, last_attempt FROM jobs').get();
      assert.equal(job.attempts, 1);
      assert.equal(job.last_attempt === null, copy === 'deleted');
    } finally { db.close(); }
  });
}

test('S5.4 loss of both deadlines before retry selection still prevents dispatch', async t => {
  const ctx = await setup(t);
  const { appendEvent } = RunStore.prototype;
  let changed = false;
  t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...rest) {
    const result = await appendEvent.call(this, event, ...rest);
    if (event.type === 'attempt_result' && event.data.attempt_count === 1) {
      ctx.change(null);
      changed = true;
    }
    return result;
  });
  await assert.rejects(ctx.run(), storage);
  assert.ok(changed);
  assert.equal(ctx.site.hits.length, 1);
  assert.deepEqual(ctx.events.map(e => e.type), ['run_started', 'attempt_started', 'attempt_result']);
});

// Exercise the browser journal without requiring an installed browser.
for (const [mode, backend] of [
  ['browser', 'chromium'], ['stealth', 'camoufox'], ['auto', 'chromium'], ['auto', 'camoufox'],
]) {
  test('S5.4 preserve retry time on a browser crash / ' + mode + ' ' + backend, async t => {
    const data_dir = await mkdtemp(join(tmpdir(), 'browser-retry-journal-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const config = validateConfig(source({ schema_version: '4', mode, allowed_backends: [backend],
      limits: { retry_transient_errors: true } }));
    const request = { schema_version: '4', source_id: config.source_id, seed_urls: ['http://127.0.0.1/item'] };
    const base = { source: config, request, source_adapter: null }, config_hash = hash(base);
    const store = new RunStore();
    const emit = (type, data) => store.appendEvent({ schema_version: '4', run_id: store.run_id,
      seq: store.seq + 1, timestamp: new Date().toISOString(), type, data });
    try {
      await store.initialize(data_dir, { ...base, config_hash, binding: hash('test') });
      await emit('run_started', { config_hash, source_id: config.source_id, source_version: config.source_version,
        source_adapter: null, adapter_version: 's54', hash_algorithm: 'sha256', normalization_version: 'sorted-json-v1',
        versions: {}, lifecycle_state: 'running', status: null });
      const start = { request_id: store.pending(1)[0].id, backend, attempt_count: 1 };
      await emit('attempt_started', start);
      const error = new CollectorError('BROWSER_CRASH', 'browser', 'fixture', true).toJSON(1, backend);
      const failed = { ...start, outcome: 'failed', duration_ms: 1, browser_version: null, error };
      await assert.rejects(emit('attempt_result', { ...failed, not_before: null }), storage);
      assert.equal(store.seq, 2);
      await emit('attempt_result', { ...failed, not_before: elapsed });
      assert.equal(store.seq, 3);
    } finally { await store.close(); }
    assert.equal((await readRun(store.run_id, { data_dir })).not_before, null);
    assert.equal((await exportRun(store.run_id, { data_dir, format: 'json' })).records, 0);
  });
}

for (const batch of [false, true]) {
  test('S5.4 Python checks request backoff separately from rate limits / batch ' + batch, async t => {
    const { data_dir, job, events, run } = await setup(t, 'auto', { retry_base_ms: 1 });
    await run();
    const source_id = job.source.source_id;
    const input = join(data_dir, 'input.json'), cli = join(data_dir, 'replay.mjs');
    await writeFile(input, JSON.stringify(batch ? { jobs: [job] } : job.source));
    const first = events.find(e => e.type === 'attempt_result');
    assert.equal(first.data.error.code, 'HTTP_ERROR');
    assert.equal(events.at(-1).data.status, 'success');
    for (const value of [elapsed, null, epoch]) {
      first.data.not_before = value;
      const rows = batch ? events.map(event => ({ source_id, event })) : events;
      await writeFile(cli, 'for (const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row));');
      const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
        ['examples/python-consumer.py', '--data-dir', data_dir, '--cli', cli, batch ? '--jobs' : '--source', input],
        { encoding: 'utf8', timeout: 15000 });
      assert.ifError(result.error);
      if (value === elapsed) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).source_id, source_id);
      } else {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Invalid retry deadline/);
        assert.equal(result.stdout, '');
      }
    }
  });
}

for (const last of [false, true]) {
  test('S5.4 reject missing auto deadline at result commit / final ' + last, async t => {
    const ctx = await setup(t, 'auto', { max_attempts_per_request: last ? 1 : 2, retry_base_ms: 1 });
    const { appendEvent } = RunStore.prototype;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if (event.type === 'attempt_result' && event.data.error) event.data.not_before = null;
      return appendEvent.call(this, event, ...args);
    });
    await assert.rejects(ctx.run(), storage);
    assert.deepEqual(ctx.events.map(e => e.type), ['run_started', 'attempt_started']);
    assert.equal(ctx.site.hits.length, 1);
    assert.equal((await readRun(ctx.id(), { data_dir: ctx.data_dir })).counts.attempts, 1);
  });
}
