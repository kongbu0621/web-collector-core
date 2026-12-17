import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, executeCleanup, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const raw = { raw: true, max_files: 2, max_bytes: 4096, retain_seconds: 3600 };
const sources = {
  raw: { evidence: raw },
  auto: { mode: 'auto', allowed_backends: ['impit'], evidence: { ...raw, screenshot: true } },
  disabled: {},
  capacity: { evidence: { ...raw, max_files: 1 } },
};
let site, root;
const samples = new Map();
before(async () => {
  root = await mkdtemp(join(tmpdir(), 's53-index-'));
  site = await fixture();
});
after(async () => {
  await site.close();
  await rm(root, { recursive: true, force: true });
});

function run(data_dir, kind, pause_signal) {
  const config = source({ ...sources[kind], respect_robots_txt: false,
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
  return collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok', site.base + '/ok?2'] },
    { data_dir, source: config, pause_signal });
}

// Change both journal copies together so agreement between them alone cannot
// satisfy the check. Every case gets a private copy of a closed, real run.
async function sample(kind, change) {
  if (!samples.has(kind)) {
    const events = await Array.fromAsync(run(root, kind));
    assert.equal(events.at(-1).data.status, 'success');
    samples.set(kind, events);
  }
  const events = samples.get(kind), id = events[0].run_id;
  const data_dir = await mkdtemp(join(root, 'copy-'));
  const folder = join('runs', id);
  await cp(join(root, folder), join(data_dir, folder), { recursive: true });
  const db = join(data_dir, folder, 'run.sqlite');
  const [first, second] = structuredClone(events.filter(e => e.type === 'page_result'));
  if (change) {
    change(second.data, first.data);
    rewrite(db, second);
  }
  return { data_dir, db, id, summary: events.at(-1).data };
}

function rewrite(file, event) {
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(event.data), event.data.request_id).changes, 1);
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq).changes, 1);
  } finally { db.close(); }
}

const file = page => page.evidence.files[0];
for (const [name, kind, change] of [
  ['missing index', 'raw', page => { delete page.evidence; }],
  ['missing decision', 'raw', page => { page.evidence.files = []; }],
  ['disabled', 'disabled', page => { page.evidence = { files: [], omitted: [{ kind: 'raw', reason: 'capacity' }] }; }],
  ['duplicate kind', 'raw', page => { page.evidence.files.push({ ...file(page), path: file(page).path.replace(/[a-f0-9-]{36}\.raw$/, randomUUID() + '.raw') }); }],
  ['saved and omitted', 'raw', page => { page.evidence.omitted.push({ kind: 'raw', reason: 'capacity' }); }],
  ['unrequested kind', 'raw', page => { page.evidence.omitted.push({ kind: 'png', reason: 'not_applicable' }); }],
  ['inapplicable raw without source deadline', 'capacity', page => { page.evidence.omitted[0].reason = 'not_applicable'; }],
  ['missing screenshot decision', 'auto', page => { page.evidence.omitted = []; }],
  ['HTTP screenshot charged', 'auto', page => { page.evidence.omitted[0].reason = 'capacity'; }],
  ['HTTP screenshot saved', 'auto', page => {
    page.evidence.omitted = [];
    page.evidence.files.push({ ...file(page), kind: 'png', path: file(page).path.replace(/\.raw$/, '.png') });
  }],
  ['foreign run', 'raw', page => { file(page).path = file(page).path.replace(/^runs\/[^/]+/, 'runs/' + randomUUID()); }],
  ['wrong directory', 'raw', page => { file(page).path = file(page).path.replace('/artifacts/', '/records/'); }],
  ['nested path', 'raw', page => { file(page).path = file(page).path.replace('/artifacts/', '/artifacts/sub/'); }],
  ['staging name', 'raw', page => { file(page).path += '.tmp'; }],
  ['invalid file ID', 'raw', page => { file(page).path = file(page).path.replace(/[a-f0-9-]{36}\.raw$/, '00000000-0000-0000-0000-000000000000.raw'); }],
  ['wrong suffix', 'raw', page => { file(page).path = file(page).path.replace(/\.raw$/, '.png'); }],
  ['expiry differs by one millisecond', 'raw', page => {
    file(page).expires_at = new Date(Date.parse(file(page).expires_at) + 1).toISOString();
  }],
  ['file over byte limit', 'raw', page => { file(page).bytes = raw.max_bytes + 1; }],
  ['reused path across pages', 'raw', (page, first) => { page.evidence = first.evidence; }],
]) {
  test('S5.3 evidence journal rejects ' + name, async () => {
    const { data_dir, db, id } = await sample(kind, change);
    const bytes = await readFile(db);
    await assert.rejects(readRun(id, { data_dir }), storage);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
    const options = { data_dir, retain_days: 0 };
    const entry = (await planCleanup(options)).entries.find(e => e.run_id === id);
    assert.equal(entry.decision, 'protected');
    assert.equal(entry.reason, 'invalid_journal');
    if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
    assert.deepEqual(await readFile(db), bytes);
  });
}

for (const kind of Object.keys(sources)) {
  test('S5.3 evidence journal accepts ' + kind, async () => {
    const { data_dir, id, summary } = await sample(kind);
    assert.deepEqual(await readRun(id, { data_dir }), summary);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 2);
    const report = await planCleanup({ data_dir, retain_days: 0 });
    assert.equal(report.entries.find(e => e.run_id === id).decision, 'candidate');
  });
}

test('S5.3 evidence journal rejects a bad index before resume dispatch', async () => {
  const data_dir = await mkdtemp(join(root, 'paused-')), pause = new AbortController();
  const events = [];
  for await (const e of run(data_dir, 'raw', pause.signal)) {
    events.push(e);
    if (e.type === 'record_committed') pause.abort();
  }
  assert.equal(events.at(-1).type, 'run_paused');
  const page = events.find(e => e.type === 'page_result'), id = page.run_id;
  const db = join(data_dir, 'runs', id, 'run.sqlite');
  file(page.data).path += '.tmp';
  rewrite(db, page);
  const bytes = await readFile(db), hits = site.hits.length;
  await assert.rejects(Array.fromAsync(resume(id, { data_dir })), storage);
  assert.deepEqual(await readFile(db), bytes);
  assert.equal(site.hits.length, hits);
});

test('S5.3 evidence journal rejects an inconsistent page before commit', async t => {
  const data_dir = await mkdtemp(join(root, 'commit-'));
  const original = RunStore.prototype.commitPage;
  let id;
  t.mock.method(RunStore.prototype, 'commitPage', function (page, ...rest) {
    id = this.run_id;
    file(page).path += '.tmp';
    return original.call(this, page, ...rest);
  });
  await assert.rejects(Array.fromAsync(run(data_dir, 'raw')), storage);
  const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE result IS NOT NULL').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 0);
  } finally { db.close(); }
});

test('S5.3 evidence journal checks committed files before replaying an undelivered page', async t => {
  const data_dir = await mkdtemp(join(root, 'cut-'));
  const original = RunStore.prototype.commitPage;
  let id;
  const cut = t.mock.method(RunStore.prototype, 'commitPage', async function (...args) {
    await original.apply(this, args);
    id = this.run_id;
    throw new CollectorError('STORAGE_ERROR', 'storage', 'Stopped before delivery.');
  });
  await assert.rejects(Array.fromAsync(run(data_dir, 'raw')), storage);
  cut.mock.restore();
  const path = join(data_dir, 'runs', id, 'run.sqlite');
  const db = new DatabaseSync(path);
  try {
    const page = JSON.parse(db.prepare('SELECT result FROM jobs WHERE result IS NOT NULL AND reported=0').get().result);
    file(page).bytes = raw.max_bytes + 1;
    db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(page), page.request_id);
  } finally { db.close(); }
  const bytes = await readFile(path);
  await assert.rejects(resume(id, { data_dir }).next(), storage);
  assert.deepEqual(await readFile(path), bytes);
});
