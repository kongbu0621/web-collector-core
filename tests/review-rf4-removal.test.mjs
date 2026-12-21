import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { collect, CollectorError, executeCleanup, exportRun, pruneLocal, validateConfig } from '../dist/index.js';
import { inventory, writeReceipt } from '../dist/storage/cleanup-files.js';
import { probeWritableFile, writeAtomicFile } from '../dist/storage/file-resources.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const missing = path => assert.rejects(readFile(path), { code: 'ENOENT' });
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'rf4-removal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function intercept(name, wrap, work) {
  const method = fs.promises[name];
  fs.promises[name] = wrap(method);
  syncBuiltinESMExports();
  try { return await work(); }
  finally { fs.promises[name] = method; syncBuiltinESMExports(); }
}

// Change the file after the actual lookup, before its result is delivered.
// Ignore missing paths and do not inject the same error during recovery.
async function afterLookup(match, change, work) {
  let hit;
  await intercept('lstat', lookup => async (path, ...options) => {
    const value = await lookup(path, ...options);
    if (!hit && match(path, value)) {
      hit = path;
      await change(path);
    }
    return value;
  }, work);
  assert.ok(hit);
  return hit;
}

for (const action of ['probe', 'rollback', 'confirm']) for (const change of ['rewrite', 'replace', 'read']) {
  test('RF4 file revision at ' + action + ' / ' + change, async t => {
    const root = await directory(t), temp = join(root, 'pending'), dest = join(root, 'output');
    const path = action === 'confirm' ? dest : temp;
    const revision = { current: undefined };
    const primary = new CollectorError('STORAGE_ERROR', 'primary', 'Interrupted write.');
    const run = () => action === 'probe' ? probeWritableFile(temp) : writeAtomicFile(temp, dest, async writer => {
      await writer.writeFile('original');
      if (action === 'rollback') throw primary;
    }, revision);
    let reads = 0;
    await afterLookup(file => file === path && ++reads === (action === 'confirm' ? 2 : 1), async () => {
      if (change === 'read') return readFile(path);
      if (change === 'replace') await rename(path, path + '.old');
      await writeFile(path, 'independent update');
    }, async () => {
      if (action === 'rollback') {
        await assert.rejects(run(), error => {
          assert.equal(error.stage, 'primary');
          if (change !== 'read') assert.deepEqual(error.cause.errors.map(e => e.stage), ['primary', 'storage']);
          return true;
        });
      } else if (change === 'read') await run();
      else await assert.rejects(run(), storage);
    });
    if (change !== 'read') assert.equal(await readFile(path, 'utf8'), 'independent update');
    else if (action === 'confirm') assert.equal(await readFile(path, 'utf8'), 'original');
    else await missing(temp);
    assert.equal(!!revision.current, action === 'confirm' && change === 'read');
    if (action !== 'confirm') await missing(dest);
  });
}

for (const action of ['expire', 'invalidate', 'prune']) for (const change of ['rewrite', 'replace']) {
  test('RF4 renewed state before ' + action + ' / ' + change, async t => {
    const data_dir = await directory(t), session = new SessionStore();
    const config = validateConfig(source({ session_ref: 'saved' }));
    const args = [data_dir, config, 'impit', 'fixture'];
    const path = join(data_dir, 'sessions', 'fixture', 'impit', 'saved', 'state.json');
    await session.open(...args);
    try {
      await session.save();
      const state = JSON.parse(await readFile(path, 'utf8'));
      if (action !== 'invalidate') {
        await session.close();
        await writeFile(path, JSON.stringify({ ...state, expires_at: 1 }));
      }
      const refreshed = JSON.stringify({ ...state, state: { marker: 'renewed' }, expires_at: Date.now() + 60000 });
      const target = { source_id: 'fixture', backend: 'impit', session_ref: 'saved' };
      const run = () => action === 'invalidate' ? session.invalidate()
        : action === 'expire' ? session.open(...args) : pruneLocal({ data_dir, target, apply: true });
      const final = { invalidate: 1, expire: 2, prune: 3 };
      let reads = 0;
      await afterLookup(file => file === path && ++reads === final[action], async () => {
        if (change === 'replace') await rename(path, path + '.old');
        await writeFile(path, refreshed);
      }, () => assert.rejects(run(), storage));
      assert.equal(await readFile(path, 'utf8'), refreshed);
      await session.close();
      await session.open(...args);
      assert.deepEqual(session.state, { marker: 'renewed' });
    } finally { await session.close(); }
  });
}

test('RF4 prune stops before deleting a replaced artifact', async t => {
  const data_dir = await directory(t), run_id = randomUUID(), dir = join(data_dir, 'runs', run_id);
  const artifacts = join(dir, 'artifacts'), path = join(artifacts, '1000000000000-' + randomUUID() + '.raw');
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(dir, 'writer.sqlite'), '');
  await writeFile(path, 'expired');
  let reads = 0;
  const run = () => pruneLocal({ data_dir, target: { run_id }, apply: true });
  await afterLookup(file => file === path && ++reads === 2, async () => {
    await rename(path, path + '.old');
    await writeFile(path, 'independent');
  }, () => assert.rejects(run(), storage));
  assert.equal(await readFile(path, 'utf8'), 'independent');
});

for (const step of ['stage', 'unlink', 'rmdir']) for (const change of ['rewrite', 'replace', 'read']) {
  test('RF4 receipt after lookup before ' + step + ' / ' + change, { skip: process.platform !== 'linux' }, async t => {
    const data_dir = await directory(t), id = randomUUID(), folder = join(data_dir, 'cleanup', id);
    const path = join(folder, 'receipt.json'), staging = step === 'stage';
    const run = staging ? join(data_dir, 'runs', id) : join(folder, 'run');
    await mkdir(folder, { recursive: true });
    await mkdir(run, { recursive: true });
    const file = join(run, 'state.json'), files = Number(step !== 'rmdir');
    if (files) await writeFile(file, 'old');
    const items = await inventory(run, 'run', () => {}, t.signal);
    await writeReceipt(data_dir, { schema_version: '1', run_id: id, operation_id: randomUUID(),
      state: staging ? 'staging' : 'deleting', created_at: new Date().toISOString(), finished_at: null,
      source_id: 'fixture', snapshot_seq: 1, files, bytes: 3 * files, items });
    const original = await readFile(path, 'utf8'), apply = () => executeCleanup({ data_dir });
    let walked = false, report;
    await intercept('opendir', open => async (...args) => {
      const handle = await open(...args);
      if (args[0] === run) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); walked = true; };
      }
      return handle;
    }, () => afterLookup(file => walked && file === path, async () => {
      if (change === 'read') return readFile(path);
      if (change === 'replace') await rename(path, join(data_dir, 'saved'));
      await writeFile(path, original + ' ');
    }, async () => { report = await apply(); }));
    if (change !== 'read') {
      assert.equal(report.entries.find(row => row.run_id === id).reason, 'invalid_cleanup_record');
      assert.equal(report.totals.pending, 1);
      assert.equal(await readFile(path, 'utf8'), original + ' ');
      assert.deepEqual(await readdir(run), files ? ['state.json'] : []);
      if (files) assert.equal(await readFile(file, 'utf8'), 'old');
      await writeFile(path, original);
      report = await apply();
    }
    assert.equal(report.totals.deleted_runs, 1);
    assert.equal((await apply()).totals.deleted_runs, 0);
  });
}

for (const step of ['before link', 'linked temporary', 'final target', 'rollback temporary', 'rollback target']) {
  test('RF4 export replaced at ' + step, async t => {
    const data_dir = await directory(t);
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:9/unused'] };
    const events = await Array.fromAsync(collect(request, { data_dir, source: source(), pause_signal: AbortSignal.abort() }));
    const id = events[0].run_id, dir = join(data_dir, 'exports', id);
    const publish = options => exportRun(id, { data_dir, format: 'json', ...options });
    let targets = 0;
    const match = (file, stat) => {
      if (!file.startsWith(dir + sep)) return false;
      if (file.endsWith('.tmp')) {
        if (step === 'rollback target' && stat.nlink === 2n) throw new Error('Interrupt publication');
        if (step === 'linked temporary') return stat.nlink === 2n;
        return step === 'before link' || step === 'rollback temporary';
      }
      return step === 'rollback target' || (step === 'final target' && ++targets === 2);
    };
    const changed = await afterLookup(match, async path => {
      await rename(path, join(data_dir, 'saved'));
      await writeFile(path, 'independent export');
    }, () => assert.rejects(publish(step === 'rollback temporary' ? { max_bytes: 1 } : {}), storage));
    assert.equal(await readFile(changed, 'utf8'), 'independent export');
    assert.deepEqual(await readdir(dir), [changed.slice(dir.length + 1)]);
    const report = await publish();
    assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), []);
  });
}

for (const swap of [true, false]) {
  test('RF4 receipt preparation directory after rollback unlink / replace=' + swap,
    { skip: process.platform !== 'linux' }, async t => {
      const data_dir = await directory(t), site = await fixture();
      t.after(() => site.close());
      const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
      const events = await Array.fromAsync(collect(request, { data_dir, source: source({ respect_robots_txt: false }) }));
      const id = events[0].run_id, target = join(data_dir, 'cleanup', id);
      const apply = () => executeCleanup({ data_dir, retain_days: 0, run_ids: [id] });
      let prepared, removed = false;
      const interrupted = () => intercept('rename', move => async (from, to) => {
        if (to === target) {
          prepared = from;
          throw new Error('Stop before publishing the receipt');
        }
        return move(from, to);
      }, () => intercept('unlink', unlink => async path => {
        await unlink(path);
        if (prepared && path === join(prepared, 'receipt.json')) {
          removed = true;
          if (swap) {
            await rename(prepared, join(data_dir, 'original'));
            await mkdir(prepared);
          }
        }
      }, apply));
      if (swap) {
        await assert.rejects(interrupted(), storage);
        assert.deepEqual(await readdir(prepared), []);
        await rename(prepared, join(data_dir, 'replacement'));
      } else {
        assert.equal((await interrupted()).totals.failed, 1);
        await assert.rejects(readdir(prepared), { code: 'ENOENT' });
      }
      assert.ok(removed);
      assert.equal((await apply()).totals.deleted_runs, 1);
      assert.equal((await apply()).totals.deleted_runs, 0);
    });
}
