import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, CollectorError, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const proto = RunStore.prototype, { appendEvent } = proto;
const auto = (...allowed_backends) => ({ mode: 'auto', allowed_backends });

async function setup(t, path, options = {}, limits = {}, second = false) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-policy-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, ...options, limits: {
    min_interval_ms: 0, run_timeout_ms: 60000, retry_transient_errors: true, retry_base_ms: 1, ...limits,
  } });
  const seed_urls = [site.base + path];
  if (second) seed_urls.push(site.base + '/query?id=second');
  const request = { schema_version: '4', source_id: 'fixture', seed_urls };
  const seen = [];
  const id = () => seen[0].run_id;
  const run = async (events = collect(request, { data_dir, source: config })) => {
    for await (const event of events) seen.push(event);
  };
  const file = name => join(data_dir, 'runs', id(), name);
  const check = async () => {
    assert.deepEqual(seen.map(e => e.seq), seen.map((_, i) => i + 1));
    assert.deepEqual((await readFile(file('events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse), seen);
    const end = await readRun(id(), { data_dir });
    assert.equal(end.seq, seen.length);
    assert.equal((await exportRun(id(), { data_dir, format: 'json' })).records, end.counts.records);
    return end;
  };
  return { site, data_dir, file, seen, id, run, check };
}

// Mutate a schema-valid start after the scheduler has chosen its backend.
// A rejected transaction must never dispatch, charge, or occupy a sequence.
for (const [name, path, config, attempt, backend, expected] of [
  ['fixed mode', '/ok', { allowed_backends: ['chromium'] }, 1, 'chromium', ['impit']],
  ['first choice', '/ok', auto('impit', 'chromium'), 1, 'chromium', ['impit']],
  ['other request', '/ok', {}, 1, null, ['impit', 'impit']],
  ['transient retry', '/retry-once', auto('impit', 'chromium'), 2, 'chromium', ['impit', 'impit']],
  ['repeated backend', '/ok', auto('chromium', 'impit'), 2, 'chromium', ['chromium', 'impit']],
  ['skipped backend', '/ok', auto('chromium', 'camoufox', 'impit'), 2, 'impit', ['chromium', 'camoufox', 'impit']],
]) {
  test('RF3 start rollback and resume ' + name, async t => {
    const ctx = await setup(t, path, config, {}, !backend);
    let receipt;
    t.mock.method(proto, 'appendEvent', function (event, progress, ...args) {
      if (event.type === 'attempt_started' && event.data.attempt_count === attempt && !receipt) {
        receipt = progress;
        if (backend) event.data.backend = backend;
        else event.data.request_id = this.pending(2)[1].id;
      }
      return appendEvent.call(this, event, progress, ...args);
    });
    await assert.rejects(ctx.run(), storage);
    t.mock.restoreAll();
    assert.equal(receipt.committed, false);
    assert.equal(receipt.derived, 0);
    assert.equal(receipt.accepted, false);
    assert.equal(ctx.site.hits.length, Number(path === '/retry-once'));
    const state = await ctx.check();
    assert.equal(state.counts.attempts, attempt - 1);
    await ctx.run(resume(ctx.id(), { data_dir: ctx.data_dir }));
    assert.equal(ctx.seen[state.seq].type, 'run_resumed');
    assert.deepEqual(ctx.seen.filter(e => e.type === 'attempt_started').map(e => e.data.backend), expected);
    assert.equal(ctx.site.hits.length, expected.filter(b => b === 'impit').length);
    assert.equal((await ctx.check()).status, 'success');
  });
}

// Call the transaction directly so the normal scheduler cannot hide a
// duplicate attempt. The original producer must still be able to finish.
for (const [name, path, limits, atResume] of [
  ['permanent', '/status/404', {}],
  ['retry disabled', '/status/503', { retry_transient_errors: false }],
  ['per-request cap', '/retry-once', { max_attempts_per_request: 1 }],
  ['total cap', '/retry-once', { max_total_attempts: 1 }],
  ['page cap', '/ok', { max_pages: 1 }],
  ['resumed permanent', '/status/404', {}, true],
  ['resumed cap', '/retry-once', { max_total_attempts: 1 }, true],
]) {
  test('RF3 rejects extra attempt at ' + name, async t => {
    const pageCap = name === 'page cap';
    const ctx = await setup(t, path, {}, limits, pageCap);
    let start, rejected, charges = 0;
    const receipt = { committed: false, derived: 0, onCommitted: () => charges++ };
    t.mock.method(proto, 'appendEvent', async function (event, ...args) {
      const result = await appendEvent.call(this, event, ...args);
      if (event.type === 'attempt_started') start = event;
      if (atResume && event.type === 'attempt_result') throw new CollectorError('STORAGE_ERROR', 'storage', 'Cut.');
      if (event.type === (atResume ? 'run_resumed' : pageCap ? 'page_result' : 'attempt_result')) {
        const extra = structuredClone(start);
        extra.seq = event.seq + 1;
        if (pageCap) extra.data.request_id = this.pending(2)[0].id;
        else extra.data.attempt_count++;
        try { await appendEvent.call(this, extra, receipt); }
        catch (error) { rejected = error.code; }
        if (!rejected) throw new Error('Unexpected commit');
      }
      return result;
    });
    if (atResume) {
      await assert.rejects(ctx.run(), storage);
      // The interrupted writer already synced the result but did not deliver it.
      ctx.seen.push(JSON.parse((await readFile(ctx.file('events.jsonl'), 'utf8')).trim().split('\n').at(-1)));
      await ctx.run(resume(ctx.id(), { data_dir: ctx.data_dir }));
    } else await ctx.run();
    assert.equal(rejected, 'STORAGE_ERROR');
    assert.equal(receipt.committed, false);
    assert.equal(charges, 0);
    assert.equal(ctx.site.hits.length, 1);
    assert.equal((await ctx.check()).counts.attempts, 1);
  });
}

// No result yet. Even if both copies of the start agree, a backend
// unavailable at this ordinal must not steer the next invocation.
for (const [name, config, attempt, backend] of [
  ['wrong mode', {}, 1, 'chromium'],
  ['outside order', auto('impit', 'chromium'), 1, 'camoufox'],
  ['too early', auto('impit', 'chromium', 'camoufox'), 2, 'camoufox'],
]) {
  test('RF3 rejects interrupted start ' + name, async t => {
    const ctx = await setup(t, '/retry-once', config);
    t.mock.method(proto, 'appendEvent', function (event, ...args) {
      if (event.type === 'attempt_result' && event.data.attempt_count === attempt)
        throw new CollectorError('STORAGE_ERROR', 'storage', 'Cut.');
      return appendEvent.call(this, event, ...args);
    });
    await assert.rejects(ctx.run(), storage);
    t.mock.restoreAll();
    assert.equal((await ctx.check()).counts.attempts, attempt);
    const file = ctx.file('run.sqlite'), db = new DatabaseSync(file);
    try {
      const start = ctx.seen.at(-1);
      assert.equal(start.type, 'attempt_started');
      start.data.backend = backend;
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(start), start.seq);
      db.prepare('UPDATE jobs SET backend=?').run(backend);
    } finally { db.close(); }
    const before = await readFile(file), id = ctx.id(), { data_dir } = ctx;
    await assert.rejects(readRun(id, { data_dir }), storage);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
    await assert.rejects(resume(id, { data_dir }).next(), storage);
    await assert.rejects(RunStore.retentionInfo(id, data_dir), storage);
    assert.deepEqual(await readFile(file), before);
    assert.equal(ctx.site.hits.length, attempt);
  });
}

for (const cut of ['attempt_result', 'commitPage']) {
  test('RF3 resumes the selected backend after interruption before ' + cut, async t => {
    const ctx = await setup(t, '/ok', auto('chromium', 'impit'));
    const fail = () => { throw new CollectorError('STORAGE_ERROR', 'storage', 'Cut.'); };
    if (cut === 'commitPage') t.mock.method(proto, cut, fail);
    else t.mock.method(proto, 'appendEvent', function (event, ...args) {
      if (event.type === cut && event.data.backend === 'impit') fail();
      return appendEvent.call(this, event, ...args);
    });
    await assert.rejects(ctx.run(), storage);
    t.mock.restoreAll();
    assert.equal((await ctx.check()).counts.attempts, 2);
    await ctx.run(resume(ctx.id(), { data_dir: ctx.data_dir }));
    assert.deepEqual(ctx.seen.filter(e => e.type === 'attempt_started').map(e => e.data.backend),
      ['chromium', 'impit', 'impit']);
    assert.equal(ctx.site.hits.length, 2);
    assert.equal((await ctx.check()).status, 'success');
  });
}

// Alter a superseded attempt. The latest job, page, event and summary
// all still agree. Only ordered replay knows why the retry was ineligible.
for (const resumed of [false, true]) for (const fault of ['first', 'permanent', 'escalation']) {
  test('RF3 replays retry policy ' + fault + ' resumed=' + resumed, async t => {
    const ctx = await setup(t, '/retry-once', auto('impit', 'chromium'));
    if (resumed) {
      t.mock.method(proto, 'appendEvent', function (event, ...args) {
        if (event.type === 'attempt_started' && event.data.attempt_count === 2)
          throw new CollectorError('STORAGE_ERROR', 'storage', 'Cut.');
        return appendEvent.call(this, event, ...args);
      });
      await assert.rejects(ctx.run(), storage);
      t.mock.restoreAll();
      await ctx.run(resume(ctx.id(), { data_dir: ctx.data_dir }));
    } else await ctx.run();
    const end = await ctx.check();
    assert.equal(end.status, 'success');
    const file = ctx.file('run.sqlite'), db = new DatabaseSync(file);
    try {
      const [, start, result] = ctx.seen;
      if (fault === 'first') start.data.backend = result.data.backend = result.data.error.backend = 'chromium';
      else {
        result.data.error.retryable = false;
        result.data.not_before = null;
        if (fault === 'escalation') result.data.error.code = 'CONTENT_INVALID';
      }
      for (const event of [start, result])
        db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq);
    } finally { db.close(); }
    const before = await readFile(file), id = ctx.id(), { data_dir } = ctx;
    assert.deepEqual(await readRun(id, { data_dir }), end);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
    await assert.rejects(RunStore.retentionInfo(id, data_dir), storage);
    assert.deepEqual(await readFile(file), before);
    assert.equal(ctx.site.hits.length, 2);
  });
}
