import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, executeCleanup, planCleanup } from '../dist/index.js';
import { writeReceipt } from '../dist/storage/cleanup-files.js';
import { LocalLock } from '../dist/storage/local-lock.js';
import { fixture, source } from './fixture.mjs';

const linux = { skip: process.platform !== 'linux' };
const max = Number.MAX_SAFE_INTEGER;
const overflow = { code: 'STORAGE_ERROR', stage: 'cleanup' };

async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf4-totals-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  return { data_dir, retain_days: 0 };
}

// Simulate interruption after unlink but before completing the receipt.
// Only the original logical size is needed, even at the safe integer limit.
async function pending({ data_dir }, bytes) {
  const run_id = randomUUID(), dir = join(data_dir, 'cleanup', run_id);
  await mkdir(dir, { recursive: true });
  const root = { area: 'run', kind: 'directory', dev: '1', ino: '1', size: 0, mtime: '1', path: '' };
  await writeReceipt(data_dir, {
    schema_version: '1', source_id: 'fixture', run_id, operation_id: randomUUID(),
    state: 'deleting', created_at: new Date().toISOString(), finished_at: null, snapshot_seq: 3,
    bytes, files: 1, items: [root, { ...root, path: 'records.jsonl', kind: 'file', ino: '2', size: bytes }],
  });
  return { run_id, read: () => readFile(join(dir, 'receipt.json'), 'utf8') };
}

async function fresh(t, { data_dir }) {
  const site = await fixture();
  t.after(() => site.close());
  const events = await Array.fromAsync(collect({
    schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'],
  }, { data_dir, source: source({ respect_robots_txt: false }) }));
  assert.equal(events.at(-1).data.status, 'success');
  const id = events[0].run_id;
  const run = join(data_dir, 'runs', id), dir = join(data_dir, 'exports', id);
  const file = join(dir, randomUUID() + '.json');
  const add = async () => { await mkdir(dir, { recursive: true }); await writeFile(file, '1'); };
  return { id, run, dir, file, add };
}

for (const [a, b] of [[max, 0], [max - 1, 1], [max, 1], [max - 1, 3]]) {
  test('RF4 cleanup pending totals ' + a + ' + ' + b, linux, async t => {
    const options = await setup(t);
    const left = await pending(options, a), right = await pending(options, b);
    const plan = await planCleanup(options);
    assert.equal(plan.totals.estimated_reclaimable_bytes, 0);
    assert.deepEqual(plan.entries.map(e => e.reason), ['cleanup_pending', 'cleanup_pending']);
    if (BigInt(a) + BigInt(b) > BigInt(max)) {
      const contents = () => Promise.all([left.read(), right.read()]);
      const before = await contents();
      await assert.rejects(executeCleanup(options), overflow);
      assert.deepEqual(await contents(), before);
      // Selection must exclude the other receipt. A completed receipt must
      // not consume any of the next batch's representable total either.
      const first = await executeCleanup({ ...options, run_ids: [left.run_id] });
      assert.equal(first.totals.deleted_bytes, a);
      assert.equal(first.entries.find(e => e.run_id === right.run_id).reason, 'not_selected');
      assert.equal((await executeCleanup(options)).totals.deleted_bytes, b);
    } else {
      const result = await executeCleanup(options);
      assert.equal(result.status, 'completed');
      assert.equal(result.totals.deleted_runs, 2);
      assert.equal(result.totals.deleted_files, 2);
      assert.equal(result.totals.deleted_bytes, max);
    }
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  });
}

for (const excess of [0, 1]) {
  test('RF4 cleanup new and pending total max + ' + excess, linux, async t => {
    const options = await setup(t);
    const { id, run } = await fresh(t, options);
    const bytes = (await planCleanup(options)).totals.estimated_reclaimable_bytes;
    assert.ok(bytes > 0);
    const prior = await pending(options, max - bytes + excess);
    const before = await prior.read();
    assert.equal((await planCleanup(options)).totals.estimated_reclaimable_bytes, bytes);
    if (excess) {
      await assert.rejects(executeCleanup(options), overflow);
      assert.equal(await prior.read(), before);
      assert.ok(fs.existsSync(join(run, 'run.sqlite')));
      assert.ok(!fs.existsSync(join(options.data_dir, 'cleanup', id)));
      assert.equal((await executeCleanup({ ...options, run_ids: [id] })).totals.deleted_bytes, bytes);
    } else {
      const result = await executeCleanup(options);
      assert.equal(result.totals.deleted_runs, 2);
      assert.equal(result.totals.deleted_bytes, max);
    }
  });
}

test('RF4 cleanup preview checks the sum of individually valid candidates', async t => {
  const options = await setup(t);
  const first = await fresh(t, options), second = await fresh(t, options);
  await first.add();
  const plan = await planCleanup(options);
  assert.equal(plan.totals.candidates, 2);
  const { lstat } = fs.promises;
  let extra = BigInt(max - plan.totals.estimated_reclaimable_bytes);
  fs.promises.lstat = async (path, ...args) => {
    const stat = await lstat(path, ...args);
    if (path === first.file) stat.size += extra;
    return stat;
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await planCleanup(options)).totals.estimated_reclaimable_bytes, max);
    extra++;
    await assert.rejects(planCleanup(options), overflow);
    if (process.platform === 'linux') await assert.rejects(executeCleanup(options), overflow);
    assert.ok(fs.existsSync(first.file) && fs.existsSync(second.run));
  } finally {
    fs.promises.lstat = lstat;
    syncBuiltinESMExports();
  }
});

for (const change of ['added', 'removed', 'over limit']) {
  test('RF4 cleanup rechecks export paths and totals / ' + change, linux, async t => {
    const options = await setup(t);
    const { id, run, dir, file, add } = await fresh(t, options);
    const base = (await planCleanup(options)).totals.estimated_reclaimable_bytes;
    if (change === 'removed') await add();
    if (change === 'over limit') await pending(options, max - base);
    const { acquire } = LocalLock.prototype;
    let changed = false;
    LocalLock.prototype.acquire = async function (path, ...args) {
      if (path === join(run, 'writer.sqlite') && !changed) {
        changed = true;
        if (change === 'removed') await rm(dir, { recursive: true });
        else await add();
      }
      return acquire.call(this, path, ...args);
    };
    let result;
    try { result = await executeCleanup(options); }
    finally { LocalLock.prototype.acquire = acquire; }
    assert.ok(changed);
    const entry = result.entries.find(e => e.run_id === id);
    const paths = ['runs/' + id];
    if (change !== 'removed') paths.push('exports/' + id);
    assert.deepEqual(entry.paths, paths);
    if (change === 'over limit') {
      assert.equal(result.status, 'partial');
      assert.equal(entry.outcome, 'failed');
      assert.equal(entry.reason, 'unsafe_entry');
      assert.equal(entry.receipt_path, null);
      assert.equal(result.totals.deleted_bytes, max - base);
      assert.ok(fs.existsSync(file) && fs.existsSync(run));
      assert.ok(!fs.existsSync(join(options.data_dir, 'cleanup', id)));
      assert.equal((await executeCleanup(options)).totals.deleted_bytes, base + 1);
    } else {
      assert.equal(result.status, 'completed');
      assert.equal(entry.outcome, 'deleted');
      assert.equal(result.totals.deleted_bytes, base + Number(change === 'added'));
      assert.ok(!fs.existsSync(dir) && !fs.existsSync(run));
    }
    assert.equal((await executeCleanup(options)).totals.deleted_bytes, 0);
  });
}
