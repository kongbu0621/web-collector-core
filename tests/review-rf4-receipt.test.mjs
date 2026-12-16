import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { executeCleanup, planCleanup } from '../dist/index.js';
import { inventory, readReceipt, writeReceipt } from '../dist/storage/cleanup-files.js';

async function setup(t, phase) {
  const root = await mkdtemp(join(tmpdir(), 'rf4-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID(), folder = join(root, 'cleanup', id), path = join(folder, 'receipt.json');
  const paths = {
    run: join(root, 'runs', id), exports: join(root, 'exports', id),
    stagedRun: join(folder, 'run'), stagedExports: join(folder, 'exports'),
  };
  const staging = ['move run', 'move exports', 'start deletion'].includes(phase);
  const completed = phase === 'preview';
  const run = staging ? paths.run : paths.stagedRun;
  const state = join(run, 'state.json'), output = join(paths.exports, randomUUID() + '.json');
  const items = [];
  await mkdir(folder, { recursive: true });
  if (!completed) {
    await mkdir(run, { recursive: true });
    await writeFile(state, 'data');
    items.push(...await inventory(run, 'run', () => {}, t.signal));
    if (phase === 'move exports') {
      await mkdir(paths.exports, { recursive: true });
      await writeFile(output, 'data');
      items.push(...await inventory(paths.exports, 'exports', () => {}, t.signal));
    }
  }
  const operation_id = randomUUID(), created_at = new Date().toISOString();
  const files = items.filter(item => item.kind === 'file').length;
  await writeReceipt(root, { schema_version: '1', run_id: id, operation_id, created_at,
    state: completed ? 'completed' : staging ? 'staging' : 'deleting',
    finished_at: completed ? created_at : null, source_id: 'fixture', snapshot_seq: 1,
    files, bytes: 4 * files, items });
  return { root, id, operation_id, paths, folder, path, state, output, options: { data_dir: root, run_ids: [id] } };
}

// Let the real filesystem lookup finish, then change a different path before
// the caller receives its result. The receipt itself can be entirely intact.
async function afterLookup(row, phase, change, task) {
  const { path, folder, state, output } = row;
  const lookup = fs.promises.lstat;
  let scanned = false, publishedReads = 0, fired = false;
  const match = file => {
    if (file === (phase === 'move exports' ? output : state)) scanned = true;
    if (phase === 'start deletion' || phase === 'publish')
      return file.startsWith(join(folder, 'receipt-')) && file.endsWith('.tmp');
    if (file !== path) return false;
    if (phase === 'preview') return ++publishedReads === 2;
    if (phase === 'confirm') {
      // Two publication checks surround the directory sync. The final
      // receipt lookup follows the four asynchronous absence checks.
      return JSON.parse(fs.readFileSync(path, 'utf8')).state === 'completed' && ++publishedReads === 3;
    }
    return scanned && (phase !== 'directory' || !fs.existsSync(state));
  };
  fs.promises.lstat = async (file, ...args) => {
    const current = await lookup(file, ...args);
    if (!fired && match(file)) {
      fired = true;
      await change();
    }
    return current;
  };
  syncBuiltinESMExports();
  try {
    const result = await task();
    assert.ok(fired, 'missed ' + phase);
    return result;
  } finally {
    fs.promises.lstat = lookup;
    syncBuiltinESMExports();
  }
}

const detached = ['run', 'exports', 'stagedExports'];
const absent = [...detached, 'stagedRun'];
const cases = {
  'move run': ['exports', 'stagedExports'],
  'move exports': ['run'],
  'start deletion': detached,
  file: detached, directory: detached,
  publish: absent, confirm: absent, preview: [...absent, 'receipt'],
};
for (const [phase, locations] of Object.entries(cases)) for (const location of [...locations, 'control']) {
  test('RF4 receipt path at ' + phase + ' / ' + location, { skip: phase !== 'preview' && process.platform !== 'linux' }, async t => {
    const row = await setup(t, phase);
    const { root, id, path, options, paths, operation_id } = row;
    const previous = await readFile(path);
    const conflict = locations.includes(location), extra = paths[location];
    const preview = () => planCleanup(options), apply = () => executeCleanup(options);
    const report = await afterLookup(row, phase, async () => {
      if (!conflict) return readFile(path);
      if (location === 'receipt') {
        await rename(path, join(root, 'saved'));
        return writeFile(path, previous);
      }
      await mkdir(extra, { recursive: true });
      await writeFile(join(extra, 'keep'), 'independent');
    }, phase === 'preview' ? preview : apply);
    const entry = report.entries.find(e => e.run_id === id);
    if (phase === 'preview') {
      assert.equal(entry.reason, conflict ? 'invalid_cleanup_record' : 'cleanup_completed');
      assert.equal(report.totals.candidates, 0);
    } else if (conflict) {
      assert.equal(report.status, 'partial');
      assert.equal(entry.outcome, 'pending');
      assert.equal(entry.reason, 'unsafe_entry');
      assert.equal(report.totals.deleted_runs, 0);
      assert.equal(report.totals.deleted_files, 0);
      assert.equal(report.totals.deleted_bytes, 0);
      if (phase === 'confirm') {
        assert.equal(JSON.parse(await readFile(path)).state, 'completed');
        await assert.rejects(readReceipt(root, id), { reason: 'invalid_cleanup_record' });
      } else assert.deepEqual(await readFile(path), previous);
      if (phase === 'move run' || phase === 'file') assert.equal(await readFile(row.state, 'utf8'), 'data');
      if (phase === 'move exports') assert.equal(await readFile(row.output, 'utf8'), 'data');
      if (phase === 'start deletion') assert.equal(await readFile(join(paths.stagedRun, 'state.json'), 'utf8'), 'data');
      if (phase === 'directory') assert.deepEqual(await readdir(paths.stagedRun), []);
    } else {
      assert.equal(report.status, 'completed');
      assert.equal(report.totals.deleted_runs, 1);
    }
    if (extra) {
      assert.equal(await readFile(join(extra, 'keep'), 'utf8'), 'independent');
      await rename(extra, join(root, 'saved'));
    }
    if (process.platform === 'linux') {
      assert.equal((await apply()).totals.deleted_runs, Number(conflict && !['confirm', 'preview'].includes(phase)));
      assert.equal((await apply()).totals.deleted_runs, 0);
    }
    assert.equal((await readReceipt(root, id)).operation_id, operation_id);
  });
}
