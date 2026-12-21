import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, readRun, resume, validateConfig } from '../dist/index.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const posix = { skip: process.platform === 'win32' };
const config = (extra = {}) => validateConfig(source({ session_ref: 'local', ...extra }));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 's53-session-'));
  const dir = join(root, 'sessions', 'fixture', 'impit', 'local');
  const store = new SessionStore();
  const open = extra => store.open(root, config(extra), 'impit', 'fixture');
  t.after(async () => {
    try { await store.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return { root, dir, file: join(dir, 'state.json'), writer: join(dir, 'writer.sqlite'), store, open };
}

function intercept(t, object, name, wrap) {
  const hook = t.mock.method(object, name, wrap(object[name]));
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
}

function onDirectory(t, dir, phase, after) {
  let calls = 0;
  intercept(t, fs.promises, 'open', open => async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === dir) {
      const original = handle[phase].bind(handle);
      handle[phase] = async () => {
        await original();
        if (++calls === 1) await after(handle);
      };
    }
    return handle;
  });
  return () => calls;
}

// File timestamps can have more precision than Date.now(). Vary only the
// timestamp returned for this file, without depending on the host FS clock.
for (const [ms, ns, saved, expired] of [
  [0, -1, undefined, true], [0, 0, undefined, true], [0, 1, undefined, false],
  [2, 0, undefined, true], [0, 1, 0, true], [0, -1, 1, true], [0, 1, 1, false],
]) {
  test('S5.3 idle boundary ms=' + ms + ' ns=' + ns + ' saved=' + saved, async t => {
    const { store, open, file } = await setup(t);
    await open();
    store.state = { marker: 'original' };
    await store.save();
    await store.close();
    const base = 1797546300000 + ms, now = base + 1000;
    const timestamp = BigInt(base) * 1000000n + BigInt(ns);
    if (saved !== undefined)
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), expires_at: now + saved }));
    const bytes = await readFile(file);
    t.mock.method(Date, 'now', () => now);
    const adjust = (path, value) => {
      if (path === file && value) {
        if (typeof value.mtimeNs === 'bigint') value.mtimeNs = timestamp;
        else value.mtimeMs = Number(timestamp) / 1e6;
      }
      return value;
    };
    intercept(t, fs.promises, 'lstat', lookup => async (path, ...args) => adjust(path, await lookup(path, ...args)));
    intercept(t, fs, 'lstatSync', lookup => (path, ...args) => adjust(path, lookup(path, ...args)));
    await open({ session_idle_seconds: 1 });
    assert.deepEqual(store.state, expired ? {} : { marker: 'original' });
    if (expired) await assert.rejects(readFile(file), { code: 'ENOENT' });
    else assert.deepEqual(await readFile(file), bytes);
  });
}

async function prepare(t, action) {
  const paths = await setup(t);
  const { store, open, file } = paths;
  await open();
  if (action !== 'empty') await store.save();
  if (action === 'expire') {
    await store.close();
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), expires_at: 1 }));
  }
  return { ...paths, remove: () => action === 'expire' ? open() : store.invalidate() };
}

test('S5.3 initial absence must still hold when accepting an empty session', async t => {
  const { file, open } = await setup(t);
  intercept(t, fs.promises, 'lstat', lookup => async (path, ...args) => {
    try { return await lookup(path, ...args); }
    catch (error) {
      if (path === file && error.code === 'ENOENT') await writeFile(file, 'new file', { flag: 'wx' });
      throw error;
    }
  });
  await assert.rejects(open(), storage);
  assert.equal(await readFile(file, 'utf8'), 'new file');
});

for (const action of ['expire', 'invalidate', 'empty']) {
  test('S5.3 ' + action + ' rechecks state after acquiring the directory', posix, async t => {
    const { file, dir, remove } = await prepare(t, action);
    intercept(t, fs.promises, 'open', open => async (path, ...args) => {
      if (path === dir) await writeFile(file, 'new file');
      return open(path, ...args);
    });
    await assert.rejects(remove(), storage);
    assert.equal(await readFile(file, 'utf8'), 'new file');
  });

  for (const change of ['recreate on sync', 'recreate on close', 'move writer', 'replace directory']) {
    test('S5.3 ' + action + ' / ' + change, posix, async t => {
      const { store, open, file, dir, writer, remove } = await prepare(t, action);
      const calls = onDirectory(t, dir, change.endsWith('close') ? 'close' : 'sync', async () => {
        if (change === 'move writer') await rename(writer, writer + '.old');
        else if (change === 'replace directory') {
          // Keep the writer inode unchanged. The directory itself must match.
          await rename(dir, dir + '.old');
          await mkdir(dir);
          await rename(join(dir + '.old', 'writer.sqlite'), writer);
        } else await writeFile(file, 'new file', { flag: 'wx' });
      });
      await assert.rejects(remove(), storage);
      assert.equal(calls(), 1);
      assert.deepEqual(store.state, {});
      if (action !== 'expire') {
        await assert.rejects(store.invalidate(), storage);
        await store.save();
        assert.equal(calls(), 1);
      }
      await store.close();
      if (change.startsWith('recreate')) {
        assert.equal(await readFile(file, 'utf8'), 'new file');
        await rename(file, file + '.new');
      }
      if (change === 'move writer') await rename(writer + '.old', writer);
      await open();
      assert.deepEqual(store.state, {});
    });
  }
}

for (const action of ['expire', 'invalidate']) {
  test('S5.3 ' + action + ' preserves unlink, sync and close failures', posix, async t => {
    const { dir, file, remove } = await prepare(t, action);
    const original = await readFile(file);
    const fail = () => { throw new Error('fixture path'); };
    intercept(t, fs.promises, 'open', open => async (path, ...args) => {
      const handle = await open(path, ...args);
      if (path === dir) {
        const close = handle.close.bind(handle);
        handle.sync = fail;
        handle.close = async () => { await close(); fail(); };
      }
      return handle;
    });
    intercept(t, fs.promises, 'unlink', unlink => path => path === file ? fail() : unlink(path));
    await assert.rejects(remove(), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      assert.deepEqual(error.cause?.errors.map(e => e.code), Array(3).fill(storage.code));
      return true;
    });
    assert.deepEqual(await readFile(file), original);
  });

  test('S5.3 ' + action + ' syncs the original directory after unlink', posix, async t => {
    const { dir, file, remove } = await prepare(t, action);
    const identity = await stat(dir, { bigint: true });
    let synced;
    onDirectory(t, dir, 'sync', async handle => { synced = await handle.stat({ bigint: true }); });
    intercept(t, fs.promises, 'unlink', unlink => async path => {
      await unlink(path);
      if (path === file) {
        await rename(dir, dir + '.old');
        await mkdir(dir);
      }
    });
    await assert.rejects(remove(), storage);
    assert.equal(synced?.dev, identity.dev);
    assert.equal(synced?.ino, identity.ino);
  });
}

for (const action of ['invalidate', 'save']) {
  test('S5.3 ' + action + ' rejects a redirected session directory', posix, async t => {
    const { dir, file, store } = await prepare(t, action);
    const before = await readFile(file);
    await rename(dir, dir + '.old');
    await symlink(dir + '.old', dir);
    store.state = { marker: 'new' };
    await assert.rejects(store[action](), storage);
    assert.deepEqual(await readFile(file), before);
  });
}

for (const action of ['expire', 'invalidate', 'save']) {
  test('S5.3 ' + action + ' preserves the file when a legacy writer appears', async t => {
    const { store, file, writer, dir, remove } = await prepare(t, action);
    const before = await readFile(file);
    const legacy = join(dir, 'writer.lock');
    if (action === 'expire') {
      intercept(t, fs.promises, 'lstat', lookup => async (path, ...args) => {
        const stat = await lookup(path, ...args);
        if (path === writer) await writeFile(legacy, 'legacy');
        return stat;
      });
    } else await writeFile(legacy, 'legacy');
    await assert.rejects(action === 'save' ? store.save() : remove(), storage);
    assert.deepEqual(await readFile(file), before);
    assert.equal(await readFile(legacy, 'utf8'), 'legacy');
  });
}

test('S5.3 unconfirmed 401 cleanup stops the page and leaves a resumable run', posix, async t => {
  const site = await fixture();
  t.after(() => site.close());
  const { root: data_dir, dir, file } = await setup(t);
  const settings = source({ respect_robots_txt: false, session_ref: 'local', session_clear_on_auth_failure: true });
  const run = path => collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] },
    { data_dir, source: settings });
  await Array.fromAsync(run('/ok'));
  const calls = onDirectory(t, dir, 'close', () => writeFile(file, 'new file', { flag: 'wx' }));
  const events = [];
  await assert.rejects(async () => { for await (const event of run('/status/401')) events.push(event); }, storage);
  assert.equal(calls(), 1);
  assert.equal(await readFile(file, 'utf8'), 'new file');
  assert.equal(events.at(-1).type, 'attempt_started');
  const id = events[0].run_id;
  assert.equal((await readRun(id, { data_dir })).resumable, true);
  await rename(file, file + '.new');
  const retried = await Array.fromAsync(resume(id, { data_dir }));
  assert.equal(retried.find(e => e.type === 'page_result').data.error.code, 'AUTH_REQUIRED');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});
