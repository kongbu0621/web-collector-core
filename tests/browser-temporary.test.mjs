import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { acquireBrowser } from '../dist/backends/browser-launch.js';
import { ResourceScope } from '../dist/core/resource-scope.js';

const files = { backend: 'chromium', build: 'chromium-headless', executable: '/fixture', version: '1', directory: '/' };

test('Chromium isolates temporary files until each browser closes', async t => {
  const original = chromium.launch, roots = [], actions = [];
  const parent = await mkdtemp(join(tmpdir(), 'browser-owner-'));
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = parent;
  t.after(async () => {
    chromium.launch = original;
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await rm(parent, { recursive: true, force: true });
  });
  chromium.launch = async ({ env }) => {
    const directory = env?.TMPDIR;
    if (process.platform !== 'linux') {
      assert.equal(directory, undefined);
      return { version: () => files.version, close: async () => actions.push('closed') };
    }
    assert.equal((await lstat(directory)).mode & 0o077, 0);
    assert.notEqual(directory, parent);
    roots.push(directory);
    const file = join(directory, '.org.chromium.Chromium.fixture');
    await writeFile(file, 'fixture');
    return { version: () => files.version, close: async () => actions.push(await readFile(file, 'utf8')) };
  };
  const owners = [new ResourceScope(), new ResourceScope()];
  await Promise.all(owners.map(scope => acquireBrowser(scope, 20, files, true, new AbortController().signal)));
  assert.equal(process.env.TMPDIR, parent);
  assert.deepEqual(await owners[0].close(), []);
  assert.deepEqual(await owners[0].close(), []);
  if (process.platform === 'linux') {
    assert.notEqual(roots[0], roots[1]);
    assert.equal((await Promise.allSettled(roots.map(dir => lstat(dir)))).filter(s => s.status === 'fulfilled').length, 1);
  }
  assert.deepEqual(await owners[1].close(), []);
  for (const path of roots) await assert.rejects(lstat(path), { code: 'ENOENT' });
  assert.deepEqual(actions, Array(2).fill(process.platform === 'linux' ? 'fixture' : 'closed'));
});

test('Chromium cleans failed launches and refuses replaced temporary directories', async t => {
  const original = chromium.launch;
  let path;
  const other = await mkdtemp(join(tmpdir(), 'unrelated-'));
  t.after(async () => {
    chromium.launch = original;
    await rm(other, { recursive: true, force: true });
  });
  for (const replace of [false, true]) {
    const owner = new ResourceScope();
    chromium.launch = async ({ env }) => {
      if (process.platform === 'linux') {
        path = env.TMPDIR;
        assert.notEqual(path, tmpdir());
        await writeFile(join(path, 'file'), 'fixture');
        if (replace) {
          await rename(path, join(other, 'saved'));
          await symlink(other, path);
          t.after(() => rm(path, { force: true }));
        }
      }
      throw new Error('launch failed');
    };
    await assert.rejects(acquireBrowser(owner, 20, files, true, new AbortController().signal), { code: 'CAPABILITY_UNAVAILABLE' });
    const failures = await owner.close();
    assert.equal(failures.length, replace && process.platform === 'linux' ? 1 : 0);
    if (process.platform === 'linux') {
      if (replace) assert.equal(await readFile(join(other, 'saved/file'), 'utf8'), 'fixture');
      else await assert.rejects(lstat(path), { code: 'ENOENT' });
    }
  }
});

test('Chromium joins a pending temporary directory before closing', { timeout: 5000 }, async t => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const original = fs.mkdtemp, launch = chromium.launch;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => { release.resolve(); fs.mkdtemp = original; chromium.launch = launch; syncBuiltinESMExports(); });
  let launched = false;
  fs.mkdtemp = async (...args) => {
    const path = await original(...args);
    entered.resolve(path);
    await release.promise;
    return path;
  };
  chromium.launch = async () => { launched = true; throw Error('Unexpected launch'); };
  syncBuiltinESMExports();
  const owner = new ResourceScope(), controller = new AbortController();
  if (process.platform !== 'linux') controller.abort();
  const outcome = assert.rejects(acquireBrowser(owner, 20, files, true, controller.signal));
  const path = process.platform === 'linux' ? await entered.promise : undefined;
  controller.abort();
  let done = false;
  const closing = owner.close().then(report => { done = true; return report; });
  if (path) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    release.resolve();
  }
  await outcome;
  assert.deepEqual(await closing, []);
  assert.equal(launched, false);
  if (path) await assert.rejects(lstat(path), { code: 'ENOENT' });
});
