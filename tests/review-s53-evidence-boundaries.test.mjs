import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { collect, CollectorError, executeCleanup, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const day = 86400000;
let site, root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 's53-bounds-'));
  site = await fixture();
});
after(async () => {
  await site.close();
  await rm(root, { recursive: true, force: true });
});

async function sample(path, pause = false, bounded = true) {
  const data_dir = await mkdtemp(join(root, 'run-'));
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 30000 },
    evidence: { raw: true, max_files: 3, max_bytes: 4096, retain_seconds: 2 * 86400 },
    ...(bounded ? { retention: { source_max_days: 1 } } : {}) });
  const request = { schema_version: '4', source_id: 'fixture',
    seed_urls: (pause ? [path, '/ok?next'] : [path]).map(p => site.base + p) };
  const events = [], controller = new AbortController();
  for await (const event of collect(request, { source: config, data_dir, pause_signal: controller.signal })) {
    events.push(event);
    if (pause && event.type === 'record_committed') controller.abort();
  }
  const start = events[0], id = start.run_id, db = join(data_dir, 'runs', id, 'run.sqlite');
  const page = events.find(e => e.type === 'page_result');
  assert.ok(page);
  assert.equal(events.at(-1).type, pause ? 'run_paused' : 'run_finished');
  return { id, data_dir, db, start, page, deadline: Date.parse(start.timestamp) + day };
}

function changeExpiry(file, ms) {
  file.expires_at = new Date(ms).toISOString();
  file.path = file.path.replace(/\d{13}-/, ms + '-');
}

// Keep job, event, filename and ISO timestamp consistent with one another.
function rewrite({ db, page, start }) {
  const sql = new DatabaseSync(db);
  try {
    const put = sql.prepare('UPDATE events SET json=? WHERE seq=?');
    for (const event of [start, page]) assert.equal(put.run(JSON.stringify(event), event.seq).changes, 1);
    assert.equal(sql.prepare('UPDATE jobs SET result=? WHERE id=?')
      .run(JSON.stringify(page.data), page.data.request_id).changes, 1);
  } finally { sql.close(); }
}

async function protectedRun({ data_dir, id, db }) {
  const bytes = await readFile(db);
  await assert.rejects(readRun(id, { data_dir }), storage);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
  const options = { data_dir, retain_days: 0 };
  const entry = (await planCleanup(options)).entries.find(e => e.run_id === id);
  assert.equal(entry.decision, 'protected');
  assert.equal(entry.reason, 'invalid_journal');
  if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  assert.deepEqual(await readFile(db), bytes);
}

for (const delta of [-1, 0, 1]) {
  test('S5.3 indexed expiry relative to first run_started + source cap / ' + delta, async () => {
    const run = await sample('/ok');
    const file = run.page.data.evidence.files[0];
    changeExpiry(file, run.deadline + delta);
    rewrite(run);
    if (delta > 0) return protectedRun(run);
    assert.equal((await readRun(run.id, run)).status, 'success');
    assert.equal((await exportRun(run.id, { data_dir: run.data_dir, format: 'json' })).records, 1);
  });
}

for (const version of ['s53', 's54', 'uncapped']) {
  test('S5.3 no retroactive source deadline / ' + version, async () => {
    const run = await sample('/ok', false, version !== 'uncapped');
    if (version !== 'uncapped') run.start.data.adapter_version = version;
    changeExpiry(run.page.data.evidence.files[0], run.deadline + 1000);
    rewrite(run);
    assert.equal((await readRun(run.id, run)).status, 'success');
    assert.equal((await exportRun(run.id, { data_dir: run.data_dir, format: 'json' })).records, 1);
  });
}

for (const path of ['/invalid', '/missing']) for (const decision of ['file', 'omitted']) {
  test('S5.3 ' + path + ' cannot have an evidence decision / ' + decision, async () => {
    const run = await sample(path);
    assert.equal(run.page.data.page_status, 'failed');
    assert.equal(run.page.data.evidence, undefined);
    assert.equal((await readRun(run.id, run)).status, 'failed');
    const file = { kind: 'raw', bytes: 1, sha256: 'a'.repeat(64), expires_at: new Date(run.deadline).toISOString(),
      path: 'runs/' + run.id + '/artifacts/' + run.deadline + '-' + randomUUID() + '.raw' };
    run.page.data.evidence = decision === 'file' ? { files: [file], omitted: [] } :
      { files: [], omitted: [{ kind: 'raw', reason: 'capacity' }] };
    rewrite(run);
    await protectedRun(run);
  });
}

test('S5.3 resume rejects an overlong expiry before dispatch or output rebuild', async () => {
  const run = await sample('/ok', true);
  changeExpiry(run.page.data.evidence.files[0], run.deadline + 1);
  rewrite(run);
  const hits = site.hits.length;
  const snapshot = () => Promise.all(['run.sqlite', 'records.jsonl', 'events.jsonl'].map(name =>
    readFile(join(run.data_dir, 'runs', run.id, name))));
  const before = await snapshot();
  await assert.rejects(Array.fromAsync(resume(run.id, { data_dir: run.data_dir })), storage);
  assert.equal(site.hits.length, hits);
  assert.deepEqual(await snapshot(), before);
});

for (const path of ['/ok', '/invalid']) {
  test('S5.3 reject impossible material before page COMMIT / ' + path, async t => {
    const { commitPage } = RunStore.prototype;
    let location;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, ...args) {
      location = join(this.evidenceDirectory, '..', 'run.sqlite');
      if (path === '/ok') changeExpiry(page.evidence.files[0], Date.now() + day + 1);
      else page.evidence = { files: [], omitted: [{ kind: 'raw', reason: 'capacity' }] };
      return commitPage.call(this, page, ...args);
    });
    await assert.rejects(sample(path), storage);
    hook.mock.restore();
    const db = new DatabaseSync(location, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM jobs WHERE result IS NOT NULL').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 0);
    } finally { db.close(); }
  });
}

test('S5.3 retain an index if the runtime deadline interrupts a validated page after saving', async t => {
  const { check } = TimeBudget.prototype;
  const directory = Object.getOwnPropertyDescriptor(RunStore.prototype, 'evidenceDirectory').get;
  let writing = false;
  t.mock.getter(RunStore.prototype, 'evidenceDirectory', function () {
    writing = true;
    return directory.call(this);
  });
  t.mock.method(TimeBudget.prototype, 'check', function () {
    if (writing) this.control.abort(new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Cumulative run deadline reached.'));
    check.call(this);
  });
  const run = await sample('/ok');
  assert.equal(run.page.data.error.code, 'BUDGET_EXCEEDED');
  assert.equal(run.page.data.error.stage, 'runtime');
  assert.equal(run.page.data.evidence.files.length, 1);
  assert.equal((await readRun(run.id, run)).counts.failed_pages, 1);
  assert.equal((await exportRun(run.id, { data_dir: run.data_dir, format: 'json' })).records, 0);
});
