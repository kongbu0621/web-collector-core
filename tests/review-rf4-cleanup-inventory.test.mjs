import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { executeCleanup } from '../dist/index.js';
import { inventory, writeReceipt } from '../dist/storage/cleanup-files.js';

const linux = { skip: process.platform !== 'linux' };

async function setup(t, state, area, empty = false) {
  const root = await mkdtemp(join(tmpdir(), 'rf4-inventory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID(), folder = join(root, 'cleanup', id), saved = join(root, 'saved');
  const path = join(folder, 'receipt.json'), operation_id = randomUUID();
  await mkdir(folder, { recursive: true });
  const items = [], staged = {};
  // Visit the affected file first during removal, regardless of readdir order.
  for (const name of area === 'run' ? ['run', 'exports'] : ['exports', 'run']) {
    const base = join(folder, name), file = name === 'run' ? 'state.json' : randomUUID() + '.json';
    const dir = state === 'deleting' ? base : join(root, name === 'run' ? 'runs' : 'exports', id);
    await mkdir(dir, { recursive: true });
    if (!empty) await writeFile(join(dir, file), 'data');
    items.push(...await inventory(dir, name, () => {}, t.signal));
    staged[name] = { base, file: join(base, file) };
  }
  const files = empty ? 0 : 2;
  await writeReceipt(root, { schema_version: '1', run_id: id, operation_id, state,
    created_at: new Date().toISOString(), finished_at: null, snapshot_seq: 3, source_id: 'fixture',
    files, bytes: files * 4, items });
  return {
    staged, saved, path, operation_id, id, apply: () => executeCleanup({ data_dir: root }),
    read: async () => JSON.parse(await readFile(path, 'utf8')),
  };
}

// Use completed filesystem operations as barriers, without timers.
async function during(row, phase, change) {
  const { rename: move, opendir } = fs.promises;
  let fired = false;
  const fire = async () => {
    if (!fired) { fired = true; await change(); }
  };
  fs.promises.rename = async (from, to) => {
    await move(from, to);
    if (phase === 'moved' && to === row.staged.exports.base) await fire();
    if (phase === 'published' && to === row.path && (await row.read()).state === 'deleting') await fire();
  };
  fs.promises.opendir = async (path, ...args) => {
    const dir = await opendir(path, ...args);
    if (phase === 'walked' && path === row.staged.exports.base) {
      const close = dir.close.bind(dir);
      dir.close = async () => { await close(); await fire(); };
    }
    return dir;
  };
  syncBuiltinESMExports();
  try {
    const result = await row.apply();
    assert.ok(fired);
    return result;
  } finally {
    Object.assign(fs.promises, { rename: move, opendir });
    syncBuiltinESMExports();
  }
}

async function expectPending(row, result, state) {
  const entry = result.entries.find(e => e.run_id === row.id);
  assert.equal(result.status, 'partial');
  assert.equal(entry.outcome, 'pending');
  assert.equal(entry.reason, 'unsafe_entry');
  assert.equal(entry.receipt_path, 'cleanup/' + row.id + '/receipt.json');
  assert.equal(result.totals.pending, 1);
  assert.equal(result.totals.deleted_runs, 0);
  assert.equal(result.totals.deleted_files, 0);
  assert.equal(result.totals.deleted_bytes, 0);
  const receipt = await row.read();
  assert.equal(receipt.state, state);
  assert.equal(receipt.operation_id, row.operation_id);
  assert.ok(receipt.items.length > 0);
}

async function expectComplete(row, files) {
  const result = await row.apply();
  assert.equal(result.status, 'completed');
  assert.equal(result.totals.deleted_runs, 1);
  assert.equal(result.totals.deleted_files, files);
  assert.equal(result.totals.deleted_bytes, files * 4);
  const receipt = await row.read();
  assert.equal(receipt.operation_id, row.operation_id);
  assert.equal(receipt.state, 'completed');
  assert.equal((await row.apply()).totals.deleted_runs, 0);
}

for (const area of ['run', 'exports']) for (const kind of ['file', 'base']) {
  for (const phase of ['moved', 'published', 'walked']) {
    test('RF4 cleanup missing after ' + phase + ' / ' + area + ' / ' + kind, linux, async t => {
      const row = await setup(t, phase === 'walked' ? 'deleting' : 'staging', area);
      const target = row.staged[area][kind], peer = row.staged[area === 'run' ? 'exports' : 'run'];
      const result = await during(row, phase, () => rename(target, row.saved));
      const state = phase === 'moved' ? 'staging' : 'deleting';
      await expectPending(row, result, state);
      assert.equal(await readFile(peer.file, 'utf8'), 'data');
      assert.ok(fs.existsSync(row.saved));
      if (kind === 'base') {
        // Moving the enclosing directory preserves the original file revisions.
        await rename(row.saved, target);
        await expectComplete(row, 2);
      } else if (state === 'staging') {
        await expectPending(row, await row.apply(), state);
      }
    });
  }
  test('RF4 cleanup prior deletion / ' + area + ' / ' + kind, linux, async t => {
    const row = await setup(t, 'deleting', area);
    await rm(row.staged[area][kind], { recursive: true });
    await expectComplete(row, 2);
  });
}

for (const empty of [false, true]) {
  test('RF4 cleanup previously absent run returns / empty=' + empty, linux, async t => {
    const row = await setup(t, 'deleting', 'run', empty);
    const target = row.staged.run.base;
    await rename(target, row.saved);
    const result = await during(row, 'walked', () => rename(row.saved, target));
    await expectPending(row, result, 'deleting');
    assert.ok(fs.existsSync(target));
    await expectComplete(row, empty ? 0 : 2);
  });
  test('RF4 cleanup empty directory disappears after walk / empty=' + empty, linux, async t => {
    const row = await setup(t, 'deleting', 'run', empty);
    if (!empty) await rm(row.staged.run.file);
    const target = row.staged.run.base;
    const result = await during(row, 'walked', () => rename(target, row.saved));
    await expectPending(row, result, 'deleting');
    await rename(row.saved, target);
    await expectComplete(row, empty ? 0 : 2);
  });
}
