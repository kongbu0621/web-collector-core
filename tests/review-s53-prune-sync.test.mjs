import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneLocal } from '../dist/index.js';
import { LocalLock } from '../dist/storage/local-lock.js';

const storage = { code: 'STORAGE_ERROR' };
const posix = { skip: process.platform === 'win32' };
const artifact = (expires = 1000000000000) => expires + '-' + randomUUID() + '.raw';
async function fixture(t, kind = 'run', expires = 1000000000000) {
  const data_dir = await mkdtemp(join(tmpdir(), 's53-prune-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const run = kind === 'run';
  const target = run ? { run_id: randomUUID() } : { source_id: 'fixture', backend: 'impit', session_ref: 'local' };
  const dir = run ? join(data_dir, 'runs', target.run_id) : join(data_dir, 'sessions', 'fixture', 'impit', 'local');
  const area = run ? join(dir, 'artifacts') : dir, writer = join(dir, 'writer.sqlite');
  await mkdir(area, { recursive: true });
  await writeFile(writer, '');
  const file = join(area, run ? artifact(expires) : 'state.json');
  await writeFile(file, run ? 'expired' : JSON.stringify({
    schema_version: '1', binding: 'f'.repeat(64), expires_at: expires, state: {}
  }));
  return { area, writer, file, prune: apply => pruneLocal({ data_dir, target, apply }) };
}

function replace(t, method, wrap) {
  const hook = t.mock.method(fs.promises, method, wrap(fs.promises[method]));
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
}

// Observe the actual directory handle and writer lifetime. Keep the native
// close even in the close-failure case so the test itself leaks no handle.
function observe(t, area, onSync, onClose) {
  const actions = [];
  const close = LocalLock.prototype.close;
  t.mock.method(LocalLock.prototype, 'close', function () {
    actions.push('release');
    return close.call(this);
  });
  replace(t, 'open', open => async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path !== area) return handle;
    const sync = handle.sync.bind(handle), close = handle.close.bind(handle);
    handle.sync = async () => { actions.push('sync'); await onSync?.(handle); await sync(); };
    handle.close = async () => { actions.push('close'); await close(); await onClose?.(); };
    return handle;
  });
  return actions;
}

for (const kind of ['run', 'session']) {
  test('S5.3 ' + kind + ' retries interrupted sync even with no remaining file', posix, async t => {
    const { area, file, prune } = await fixture(t, kind);
    let calls = 0;
    const actions = observe(t, area, () => { if (++calls <= 2) throw new Error('sync'); });
    await assert.rejects(prune(true), storage);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.equal((await prune(false)).expired_files, 0);
    assert.equal(calls, 1);
    await assert.rejects(prune(true), storage);
    const retry = await prune(true);
    assert.deepEqual([retry.expired_files, retry.removed, retry.bytes], [0, 0, 0]);
    assert.equal(calls, 3);
    assert.deepEqual(actions.slice(-3), ['sync', 'close', 'release']);
  });

  test('S5.3 ' + kind + ' preserves live files on preview and sync retry', posix, async t => {
    const { area, file, prune } = await fixture(t, kind, 9999999999999);
    const before = await readFile(file), actions = observe(t, area);
    assert.equal((await prune(false)).expired_files, 0);
    assert.ok(!actions.includes('sync'));
    assert.equal((await prune(true)).removed, 0);
    assert.deepEqual(actions.slice(-3), ['sync', 'close', 'release']);
    assert.deepEqual(await readFile(file), before);
  });
}

for (const failure of ['unlink', 'unlink + sync + close']) {
  test('S5.3 partial prune / ' + failure, posix, async t => {
    const { area, prune } = await fixture(t);
    await writeFile(join(area, artifact() + '.tmp'), 'second');
    const fail = () => { if (failure !== 'unlink') throw new Error('fixture'); };
    const actions = observe(t, area, fail, fail);
    let count = 0;
    replace(t, 'unlink', unlink => async path => {
      if (++count === 2) throw new Error('unlink');
      await unlink(path);
    });
    await assert.rejects(prune(true), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      if (failure !== 'unlink') assert.deepEqual(error.cause?.errors.map(e => e.code), Array(3).fill(storage.code));
      return true;
    });
    assert.equal(count, 2);
    assert.equal((await readdir(area)).length, 1);
    assert.deepEqual(actions.slice(-3), ['sync', 'close', 'release']);
    assert.equal((await prune(false)).expired_files, 1);
  });
}

test('S5.3 prune refuses a redirected directory even when the target file is unchanged', posix, async t => {
  const { area, file, prune } = await fixture(t);
  let reads = 0;
  replace(t, 'lstat', lstat => async (path, ...args) => {
    const value = await lstat(path, ...args);
    if (path === file && ++reads === 2) {
      await rename(area, area + '-moved');
      await symlink(area + '-moved', area, 'dir');
    }
    return value;
  });
  await assert.rejects(prune(true), storage);
  assert.equal(reads, 2);
  assert.equal(await readFile(file, 'utf8'), 'expired');
});

test('S5.3 prune flushes the original directory when it moves after unlink', posix, async t => {
  const { area, prune } = await fixture(t);
  const original = (await fs.promises.stat(area)).ino;
  let synced;
  const actions = observe(t, area, async handle => { synced = (await handle.stat()).ino; });
  replace(t, 'unlink', unlink => async path => {
    await unlink(path);
    await rename(area, area + '-moved');
    await mkdir(area);
  });
  await assert.rejects(prune(true), storage);
  assert.equal(synced, original);
  assert.deepEqual(actions.slice(-3), ['sync', 'close', 'release']);
});

test('S5.3 prune detects a writer change during sync', posix, async t => {
  const { area, writer, prune } = await fixture(t);
  const actions = observe(t, area, async () => {
    await rename(writer, writer + '.old');
    await writeFile(writer, '');
  });
  await assert.rejects(prune(true), storage);
  assert.deepEqual(actions.slice(-3), ['sync', 'close', 'release']);
});

for (const kind of ['run', 'session']) {
  test('S5.3 ' + kind + ' prune cannot confirm removal of a recreated file', posix, async t => {
    const { area, file, prune } = await fixture(t, kind);
    const actions = observe(t, area, () => writeFile(file, 'replacement', { flag: 'wx' }));
    await assert.rejects(prune(true), storage);
    assert.equal(await readFile(file, 'utf8'), 'replacement');
    assert.deepEqual(actions.slice(-3), ['sync', 'close', 'release']);
  });
}

test('S5.3 prune checks the whole inventory after acquiring the directory handle', posix, async t => {
  const { area, file, prune } = await fixture(t);
  const live = join(area, artifact(9999999999999));
  await writeFile(live, 'original');
  replace(t, 'open', open => async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === area) await writeFile(live, 'changed while opening');
    return handle;
  });
  await assert.rejects(prune(true), storage);
  assert.equal(await readFile(file, 'utf8'), 'expired');
  assert.equal(await readFile(live, 'utf8'), 'changed while opening');
});

test('S5.3 prune does not create an absent artifact directory', async t => {
  const { area, prune } = await fixture(t);
  await rename(area, area + '-unused');
  const actions = observe(t, area);
  assert.equal((await prune(true)).removed, 0);
  await assert.rejects(readdir(area), { code: 'ENOENT' });
  assert.ok(!actions.includes('sync'));
});
