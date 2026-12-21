import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { collect, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const root = await mkdtemp(join(tmpdir(), 'rf1-timeout-'));
const limit = 1200;
const originals = new Map();
let site;

after(async () => { await site?.close(); await rm(root, { recursive: true, force: true }); });

// Use actual backpressure and the real budget. Only the selected transaction
// fails. Keep four separate journals so a recovery cannot alter a later case.
before(async () => {
  site = await fixture();
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: limit } });
  config.extraction.item_selector = 'article';
  for (const cut of ['warning', 'run_finished', 'pause-done', 'pause-pending']) {
    const data_dir = join(root, cut), pause = new AbortController(), stopped = cut.startsWith('pause');
    const seed_urls = [site.base + '/items'];
    if (cut === 'pause-pending') seed_urls.push(site.base + '/items?next');
    const { appendEvent } = RunStore.prototype;
    RunStore.prototype.appendEvent = async function (event, ...args) {
      if (event.type === cut) throw new Error('interrupted before ' + cut);
      return appendEvent.call(this, event, ...args);
    };
    let id;
    const start = async () => {
      const request = { schema_version: '4', source_id: 'fixture', seed_urls };
      for await (const event of collect(request, { data_dir, source: config, pause_signal: pause.signal })) {
        id = event.run_id;
        if (event.type === 'attempt_result') {
          if (stopped) pause.abort();
          await delay(limit + 100);
        }
      }
    };
    try {
      if (stopped) await start();
      else await assert.rejects(start(), { code: 'STORAGE_ERROR' });
    } finally { RunStore.prototype.appendEvent = appendEvent; }
    const state = await readRun(id, { data_dir });
    assert.equal(state.elapsed_ms, limit);
    assert.equal(state.lifecycle_state, stopped ? 'paused' : 'running');
    assert.equal(state.counts.pending_pages, Number(cut === 'pause-pending'));
    assert.equal(state.counts.records, 2);
    assert.deepEqual(state.errors, cut === 'run_finished' ? { BUDGET_EXCEEDED: 1 } : {});
    originals.set(cut, { data_dir, id, state });
  }
  assert.equal(site.hits.length, 4);
});

async function copy(cut) {
  const original = originals.get(cut);
  const data_dir = await mkdtemp(join(root, 'copy-'));
  await cp(original.data_dir, data_dir, { recursive: true });
  const dir = join(data_dir, 'runs', original.id);
  const edit = sql => {
    const db = new DatabaseSync(join(dir, 'run.sqlite'));
    try { db.exec(sql); } finally { db.close(); }
  };
  return { ...original, data_dir, dir, edit };
}

const removeMarker = "DELETE FROM meta WHERE key='run_timeout'";

async function checkEnding({ data_dir, dir, id, state }, reason) {
  const summary = await readRun(id, { data_dir });
  assert.equal(summary.stop_reason, reason);
  assert.equal(summary.status, { queue_exhausted: 'success', run_timeout: 'partial', caller_cancelled: 'cancelled' }[reason]);
  assert.equal(summary.elapsed_ms, limit);
  assert.deepEqual(summary.counts, state.counts);
  assert.equal(site.hits.length, 4);
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.equal(events.filter(e => e.type === 'run_finished').length, 1);
  assert.deepEqual(events.at(-1).data, summary);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')), summary);
  const warnings = events.slice(events.findLastIndex(e => e.type === 'run_resumed')).filter(e => e.type === 'warning');
  assert.deepEqual(warnings.map(e => [e.data.code, e.data.stage]),
    reason === 'queue_exhausted' ? [] : [['BUDGET_EXCEEDED', 'runtime']]);
  assert.deepEqual(summary.errors, warnings.length ? { BUDGET_EXCEEDED: 1 } : {});
  assert.equal(summary.coverage, warnings.length ? 'capped' : 'complete');
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
  await assert.rejects(resume(id, { data_dir }).next(), { code: 'RESUME_INCOMPATIBLE' });
}

for (const cut of ['warning', 'run_finished', 'pause-pending']) {
  for (const action of ['drain', 'pause', 'pause-return', 'return', 'pause-cancel']) {
    test(`RF1 exhausted resume after ${cut} keeps the first stop with ${action}`, async () => {
      const env = await copy(cut);
      // Exercise the v4 fallback with no explicit marker on the older journal.
      if (cut === 'run_finished') env.edit(removeMarker);
      const pause = new AbortController(), cancel = new AbortController();
      const seen = [];
      for await (const event of resume(env.id, { data_dir: env.data_dir, signal: cancel.signal, pause_signal: pause.signal })) {
        seen.push(event.type);
        if (event.type !== 'warning') continue;
        if (action.startsWith('pause')) pause.abort();
        if (action.endsWith('return')) break;
        if (action === 'pause-cancel') cancel.abort();
      }
      assert.deepEqual(seen, action.endsWith('return') ? ['run_resumed', 'warning'] : ['run_resumed', 'warning', 'run_finished']);
      await checkEnding(env, action === 'pause-cancel' ? 'caller_cancelled' : 'run_timeout');
    });
  }
}

for (const cut of ['pause-done', 'warning']) {
  test(`RF1 elapsed at the cap alone does not time out a completed queue after ${cut}`, async () => {
    const env = await copy(cut);
    if (cut === 'warning') env.edit(removeMarker);
    await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
    await checkEnding(env, 'queue_exhausted');
  });
}

test('RF1 a batch warning cannot prove a runtime deadline at the same elapsed time', async () => {
  const env = await copy('run_finished');
  env.edit(removeMarker + `;
    UPDATE events SET json=json_set(json,'$.data.stage','batch')
    WHERE json_extract(json,'$.type')='warning'`);
  await Array.fromAsync(resume(env.id, { data_dir: env.data_dir }));
  await checkEnding(env, 'queue_exhausted');
});

test('RF1 a failed timeout marker write rolls back the elapsed charge', async t => {
  const { data_dir, id, edit } = await copy('warning');
  edit(removeMarker + `;
    UPDATE meta SET value='100' WHERE key='elapsed_ms';
    CREATE TRIGGER interrupt_timeout BEFORE INSERT ON meta WHEN NEW.key='run_timeout'
    BEGIN SELECT RAISE(ABORT, 'interrupted settlement'); END`);
  const store = new RunStore(id);
  try {
    await store.reopen(data_dir);
    await store.repairOutputs();
    const write = t.mock.method(store, 'writeElapsed');
    assert.throws(() => store.setElapsed(limit, true), { code: 'STORAGE_ERROR' });
    assert.equal(write.mock.callCount(), 1);
  } finally { await store.close(); }
  assert.equal((await readRun(id, { data_dir })).elapsed_ms, 100);
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
});

for (const cut of ['warning', 'run_finished']) {
  test(`RF1 ${cut} timeout survives a second interrupted resume and an early pause`, async t => {
    const env = await copy(cut);
    if (cut === 'run_finished') env.edit(removeMarker);
    const { data_dir, id } = env, { appendEvent } = RunStore.prototype;
    const fault = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      const result = await appendEvent.call(this, event, ...args);
      if (event.type === 'run_resumed') throw new Error('after resume commit');
      return result;
    });
    await assert.rejects(resume(id, { data_dir }).next(), { code: 'STORAGE_ERROR' });
    fault.mock.restore();
    const paused = await Array.fromAsync(resume(id, { data_dir, pause_signal: AbortSignal.abort() }));
    assert.deepEqual(paused.map(e => e.type), ['run_resumed', 'run_paused']);
    assert.equal(paused.at(-1).data.stop_reason, 'caller_paused');
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
    await Array.fromAsync(resume(id, { data_dir }));
    await checkEnding(env, 'run_timeout');
  });
}

for (const [name, sql] of [
  ['invalid marker', "INSERT OR REPLACE INTO meta VALUES ('run_timeout','1')"],
  ['missing time', "UPDATE meta SET value='1' WHERE key='elapsed_ms'"],
]) {
  test('RF1 refuses an inconsistent timeout checkpoint with ' + name, async () => {
    const { id, dir, edit, data_dir } = await copy('warning');
    edit(sql);
    const original = await readFile(join(dir, 'run.sqlite'));
    await assert.rejects(resume(id, { data_dir }).next(), { code: 'STORAGE_ERROR' });
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    assert.deepEqual(await readFile(join(dir, 'run.sqlite')), original);
    assert.equal(site.hits.length, 4);
  });
}

test('RF1 cleanup protects a success with a contradictory timeout marker', async () => {
  const env = await copy('pause-done');
  const { data_dir, id } = env;
  await Array.fromAsync(resume(id, { data_dir }));
  await checkEnding(env, 'queue_exhausted');
  env.edit("INSERT OR REPLACE INTO meta VALUES ('run_timeout','true')");
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  const preview = await planCleanup({ data_dir, run_ids: [id], retain_days: 0 });
  assert.equal(preview.entries.find(entry => entry.run_id === id).reason, 'invalid_journal');
});

test('RF1 a committed timeout cannot be attributed to a batch warning', async () => {
  const env = await copy('warning');
  const { data_dir, id, edit } = env;
  await Array.fromAsync(resume(id, { data_dir }));
  await checkEnding(env, 'run_timeout');
  edit(`UPDATE events SET json=json_set(json,'$.data.stage','batch')
          WHERE json_extract(json,'$.type')='warning'`);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  edit(`UPDATE events SET json=json_set(json,'$.data.stop_reason','page_budget')
          WHERE json_extract(json,'$.type')='run_finished';
        UPDATE meta SET value=json_set(value,'$.stop_reason','page_budget') WHERE key='lifecycle'`);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
});

for (const reason of ['page_budget', 'max_total_attempts']) {
  test('RF1 a suppressed timeout warning still takes priority over ' + reason, async t => {
    const data_dir = await mkdtemp(join(root, 'page-limit-'));
    const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, max_records_per_page: 1, max_total_attempts: 1 } });
    config.extraction.item_selector = 'article';
    const seed_urls = [site.base + '/items'];
    if (reason === 'max_total_attempts') seed_urls.push(site.base + '/ok');
    // Expire at settlement after the page has reported BUDGET_EXCEEDED.
    const { finish } = TimeBudget.prototype;
    t.mock.method(TimeBudget.prototype, 'finish', function (...args) {
      this.expire();
      return finish.apply(this, args);
    });
    const request = { schema_version: '4', source_id: 'fixture', seed_urls };
    const events = await Array.fromAsync(collect(request, { data_dir, source: config }));
    const end = events.at(-1).data, id = end.run_id;
    assert.equal(end.stop_reason, 'run_timeout');
    assert.equal(events.some(e => e.type === 'warning'), false);
    assert.deepEqual(end.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 0);
    const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'));
    try {
      db.prepare("UPDATE events SET json=json_set(json,'$.data.stop_reason',?) WHERE seq=?").run(reason, end.seq);
      db.prepare("UPDATE meta SET value=json_set(value,'$.stop_reason',?) WHERE key='lifecycle'").run(reason);
    } finally { db.close(); }
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    const preview = await planCleanup({ data_dir, run_ids: [id], retain_days: 0 });
    assert.equal(preview.entries.find(entry => entry.run_id === id).reason, 'invalid_journal');
  });
}
