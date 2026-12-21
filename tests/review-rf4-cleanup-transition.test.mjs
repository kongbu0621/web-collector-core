import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { executeCleanup } from '../dist/index.js';
import { inventory, writeReceipt } from '../dist/storage/cleanup-files.js';

const linux = { skip: process.platform !== 'linux' };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'rf4-transition-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID(), folder = join(root, 'cleanup', id);
  const run = join(root, 'runs', id), output = join(root, 'exports', id);
  const queue = join('crawlee', randomUUID(), 'request_queues', 'default');
  const file = randomUUID() + '.json', path = join(folder, 'receipt.json');
  await mkdir(folder, { recursive: true });
  await mkdir(join(run, queue), { recursive: true });
  await mkdir(output, { recursive: true });
  await writeFile(join(run, 'state.json'), 'data');
  await writeFile(join(run, queue, '__metadata__.json'), 'data');
  await writeFile(join(output, file), 'data');
  // A directory entry change must also be visible on coarse clocks.
  for (const dir of [run, output, join(run, queue, '..'), join(run, queue)]) await utimes(dir, 1, 1);
  const items = [...await inventory(run, 'run', () => {}, t.signal),
    ...await inventory(output, 'exports', () => {}, t.signal)];
  const operation_id = randomUUID();
  await writeReceipt(root, { schema_version: '1', run_id: id, operation_id,
    state: 'staging', created_at: new Date().toISOString(), finished_at: null, snapshot_seq: 3,
    source_id: 'fixture', files: 3, bytes: 12, items });
  const staged = join(folder, 'run'), exports = join(folder, 'exports');
  return {
    id, folder, path, operation_id, exports, saved: join(root, 'saved'),
    targets: { run: join(staged, 'state.json'), queue: join(staged, queue),
      metadata: join(staged, queue, '__metadata__.json'), export: join(exports, file) },
    apply: () => executeCleanup({ data_dir: root, run_ids: [id] }),
  };
}

// Stop after a real filesystem operation, while the staging receipt is
// still authoritative. The change also runs before any subsequent retry.
async function during(row, boundary, change) {
  const { open, lstat, opendir } = fs.promises;
  let temp, fired = false;
  const fire = async () => {
    if (fired) return;
    fired = true;
    assert.equal(JSON.parse(await readFile(row.path)).state, 'staging');
    await change();
  };
  fs.promises.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    if (args[0] === 'wx+' && path.startsWith(join(row.folder, 'receipt-')) && !temp) {
      temp = path;
      if (['writeFile', 'sync', 'read', 'close'].includes(boundary)) {
        const original = handle[boundary].bind(handle);
        handle[boundary] = async (...values) => {
          const result = await original(...values);
          await fire();
          return result;
        };
      }
    }
    return handle;
  };
  fs.promises.lstat = async (path, ...args) => {
    const stat = await lstat(path, ...args);
    if (boundary === 'stat' && path === temp) await fire();
    return stat;
  };
  fs.promises.opendir = async (path, ...args) => {
    const dir = await opendir(path, ...args);
    if (boundary === 'walk' && path === row.exports) {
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
    Object.assign(fs.promises, { open, lstat, opendir });
    syncBuiltinESMExports();
  }
}

async function pending(row, result, previous) {
  const entry = result.entries.find(e => e.run_id === row.id);
  assert.equal(result.status, 'partial');
  assert.equal(entry.outcome, 'pending');
  assert.equal(entry.reason, 'unsafe_entry');
  assert.equal(result.totals.deleted_runs, 0);
  assert.equal(result.totals.deleted_files, 0);
  assert.equal(result.totals.deleted_bytes, 0);
  assert.deepEqual(await readFile(row.path), previous);
  assert.deepEqual((await readdir(row.folder)).sort(), ['exports', 'receipt.json', 'run']);
}

for (const boundary of ['writeFile', 'sync', 'read', 'close', 'stat', 'walk']) {
  for (const target of ['run', 'queue', 'metadata', 'export', 'control']) {
    test('RF4 keep staging on inventory change at ' + boundary + ' / ' + target, linux, async t => {
      const row = await setup(t), previous = await readFile(row.path);
      const affected = row.targets[target];
      const first = await during(row, boundary, () => affected ? rename(affected, row.saved) : readFile(row.path));
      if (affected) {
        await pending(row, first, previous);
        await pending(row, await row.apply(), previous);
        const peer = target === 'run' ? row.targets.export : row.targets.run;
        assert.equal(await readFile(peer, 'utf8'), 'data');
        assert.equal(await readFile(target === 'queue' ? join(row.saved, '__metadata__.json') : row.saved, 'utf8'), 'data');
        // Moving a whole directory preserves its children's file revisions.
        if (target !== 'queue') return;
        await rename(row.saved, affected);
      }
      const done = affected ? await row.apply() : first;
      assert.equal(done.status, 'completed');
      assert.equal(done.totals.deleted_files, 3);
      assert.equal(done.totals.deleted_bytes, 12);
      assert.equal(JSON.parse(await readFile(row.path)).operation_id, row.operation_id);
      assert.equal((await row.apply()).totals.deleted_runs, 0);
    });
  }
}
