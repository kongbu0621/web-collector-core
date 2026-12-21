import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';
import {collect, exportRun, readRun} from '../dist/index.js';
import {source} from './fixture.mjs';

const posix = {skip: process.platform === 'win32'};
const {open, unlink} = fs.promises;
const fail = () => { throw Object.assign(new Error('private failure detail'), {code: 'EIO'}); };
const storage = {code: 'STORAGE_ERROR'};

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 's56-rollback-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const request = {schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:9/unused']};
  const events = await Array.fromAsync(collect(request, {source: source(), data_dir: root, pause_signal: AbortSignal.abort()}));
  const id = events[0].run_id, parent = join(root, 'exports'), dir = join(parent, id);
  const snapshot = await readRun(id, {data_dir: root});
  const publish = options => exportRun(id, {data_dir: root, format: 'json', ...options});
  const old = await publish(), saved = join(root, old.path);
  const verify = async () => {
    assert.deepEqual(await readRun(id, {data_dir: root}), snapshot);
    assert.equal(await readFile(saved, 'utf8'), '[]\n');
    assert.equal((await publish()).sha256, old.sha256);
  };
  return {root, parent, dir, saved, publish, verify};
}

async function intercept(change, operation, removed = () => {}) {
  fs.promises.open = async (path, ...args) => {
    const file = await open(path, ...args);
    change(path, file, args[0]);
    return file;
  };
  fs.promises.unlink = async path => { await unlink(path); removed(path); };
  syncBuiltinESMExports();
  try { await operation(); }
  finally { Object.assign(fs.promises, {open, unlink}); syncBuiltinESMExports(); }
}

for (const fault of ['transient', 'persistent', 'replacement', 'modified', 'close failure']) {
  test('A21 export first writer stat / ' + fault, posix, async t => {
    const {dir, publish, verify} = await setup(t);
    let temporary, calls = 0;
    const order = [];
    await intercept((path, file, flags) => {
      if (path === dir) {
        const sync = file.sync.bind(file);
        file.sync = async () => { await sync(); order.push('sync'); };
      }
      if (dirname(path) !== dir || !['wx', 'wx+'].includes(flags)) return;
      temporary = path;
      const stat = file.stat.bind(file), close = file.close.bind(file);
      file.stat = async options => {
        if (++calls === 1) {
          if (fault === 'replacement') await unlink(path);
          if (['replacement', 'modified'].includes(fault)) await writeFile(path, 'other');
          fail();
        }
        if (fault === 'persistent') fail();
        return stat(options);
      };
      file.close = async () => { await close(); order.push('close'); if (fault === 'close failure') fail(); };
    }, () => assert.rejects(publish(), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      const causes = error.cause?.errors ?? [error];
      assert.equal(causes.length, fault === 'transient' ? 1 : 2);
      for (const cause of causes) assert.doesNotMatch(cause.message, /private failure detail/);
      return true;
    }), path => { if (path === temporary) order.push('unlink'); });
    assert.equal(calls, 2);
    if (fault === 'transient' || fault === 'close failure') {
      assert.deepEqual(order, ['unlink', 'close', 'sync']);
      assert.equal(fs.existsSync(temporary), false);
    } else {
      assert.deepEqual(order, ['close']);
      assert.equal(await readFile(temporary, 'utf8'), fault === 'persistent' ? '' : 'other');
    }
    await verify();
  });
}

// A failure before link can remove just the temporary name. A failure
// between link and unlink removes both. Later only the target needs rollback.
for (const phase of ['budget', 'first sync', 'second sync', 'read']) {
  for (const syncFails of [false, true]) {
    test('A21 export rollback sync / ' + phase + ' / fails=' + syncFails, posix, async t => {
      const {dir, saved, publish, verify} = await setup(t);
      let syncs = 0, hit = 0;
      const steps = [];
      const publication = {'budget': 0, 'first sync': 1, 'second sync': 2, 'read': 2}[phase];
      await intercept((path, file) => {
        if (phase === 'read' && dirname(path) === dir && path.endsWith('.json')) {
          file.read = async () => { hit++; fail(); };
        }
        if (path !== dir) return;
        const sync = file.sync.bind(file);
        file.sync = async () => {
          steps.push('sync');
          if (++syncs === publication && phase.endsWith('sync')) { hit++; fail(); }
          if (syncs > publication && syncFails) fail();
          await sync();
        };
      }, () => assert.rejects(publish(phase === 'budget' ? {max_bytes: 1} : {}), error => {
        const primary = phase === 'budget' ? 'BUDGET_EXCEEDED' : 'STORAGE_ERROR';
        assert.equal(error.code, syncFails ? 'STORAGE_ERROR' : primary);
        const causes = error.cause?.errors ?? [error];
        assert.deepEqual(causes.map(e => e.code), syncFails ? [primary, 'STORAGE_ERROR'] : [primary]);
        return true;
      }), path => { if (dirname(path) === dir) steps.push(path.endsWith('.tmp') ? 'tmp' : 'target'); });
      assert.equal(hit, Number(phase !== 'budget'));
      assert.deepEqual(steps, phase === 'budget' ? ['tmp', 'sync'] : phase === 'first sync'
        ? ['sync', 'target', 'tmp', 'sync'] : ['sync', 'tmp', 'sync', 'target', 'sync']);
      assert.deepEqual(await readdir(dir), [basename(saved)]);
      await verify();
    });
  }
}

// A directory handle must close once even if its first stat fails. A late
// close failure is reported after a verified file has already been handed off.
for (const which of ['parent', 'leaf']) {
  for (const phase of ['stat', 'close', 'stat and close']) {
    test('A21 export directory handle / ' + which + ' / ' + phase, posix, async t => {
      const {parent, dir, saved, publish, verify} = await setup(t);
      let first = true, stats = 0, closes = 0;
      await intercept((path, file) => {
        if (path !== (which === 'parent' ? parent : dir) || !first) return;
        first = false;
        const stat = file.stat.bind(file), close = file.close.bind(file);
        file.stat = async options => {
          stats++;
          if (phase.includes('stat')) fail();
          return stat(options);
        };
        file.close = async () => { closes++; await close(); if (phase.includes('close')) fail(); };
      }, () => assert.rejects(publish(), error => {
        assert.equal(error.code, 'STORAGE_ERROR');
        assert.equal((error.cause?.errors ?? [error]).length, phase === 'stat and close' ? 2 : 1);
        return true;
      }));
      assert.equal(stats, 1);
      assert.equal(closes, 1);
      const files = (await readdir(dir)).filter(name => name !== basename(saved));
      if (phase === 'close') {
        assert.equal(files.length, 1);
        assert.match(files[0], /\.json$/);
        assert.equal(await readFile(join(dir, files[0]), 'utf8'), '[]\n');
      } else assert.deepEqual(files, []);
      await verify();
    });
  }
}

// Preserve the leaf inode when swapping the parent. A file-only or leaf-only
// check would otherwise publish into a different directory tree.
for (const which of ['parent', 'leaf']) {
  for (const phase of ['before open', 'before link', 'after link', 'after read']) {
    test('A21 displaced export directory / ' + which + ' / ' + phase, posix, async t => {
      const {root, parent, dir, publish, verify} = await setup(t);
      const original = which === 'parent' ? parent : dir, moved = join(root, 'moved');
      let swaps = 0, writes = 0;
      const swap = async () => {
        if (swaps) return;
        swaps++;
        await rename(original, moved);
        await mkdir(original);
        if (which === 'parent') await rename(join(moved, basename(dir)), dir);
        await writeFile(join(dir, 'marker'), 'keep');
      };
      await intercept((path, file, flags) => {
        const writer = dirname(path) === dir && ['wx', 'wx+'].includes(flags);
        if (writer) writes++;
        const syncDir = phase === 'before open' ? parent : phase === 'after link' ? dir : null;
        if (path === syncDir || (phase === 'before link' && writer)) {
          const sync = file.sync.bind(file);
          file.sync = async () => { await sync(); await swap(); };
        }
        if (phase === 'after read' && dirname(path) === dir && path.endsWith('.json')) {
          const close = file.close.bind(file);
          file.close = async () => { await close(); await swap(); };
        }
      }, () => assert.rejects(publish(), storage));
      assert.equal(swaps, 1);
      assert.equal(writes, Number(phase !== 'before open'));
      assert.equal(await readFile(join(dir, 'marker'), 'utf8'), 'keep');
      if (which === 'leaf') assert.deepEqual(await readdir(dir), ['marker']);
      else await rename(dir, join(moved, basename(dir)));
      await rename(original, join(root, 'replacement'));
      await rename(moved, original);
      await verify();
    });
  }
}
