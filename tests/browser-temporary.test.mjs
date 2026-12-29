import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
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
  const sentinel = join(parent, 'unrelated');
  await writeFile(sentinel, 'keep');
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
    await mkdir(join(directory, 'nested'));
    await symlink(parent, join(directory, 'nested', 'link'));
    await writeFile(Buffer.concat([Buffer.from(directory + '/'), Buffer.from([0xfe])]), 'temporary');
    return { version: () => files.version, close: async () => actions.push(await readFile(file, 'utf8')) };
  };
  const owners = [new ResourceScope(), new ResourceScope()];
  await Promise.all(owners.map(async scope => {
    const phases = [];
    const checked = Object.defineProperty({ ...files }, 'recheck', { value: phase => phases.push(phase) });
    await acquireBrowser(scope, 20, checked, true, new AbortController().signal);
    assert.deepEqual(phases, [undefined, 'after-launch']);
  }));
  assert.equal(process.env.TMPDIR, parent);
  assert.deepEqual(await owners[0].close(), []);
  assert.deepEqual(await owners[0].close(), []);
  if (process.platform === 'linux') {
    assert.notEqual(roots[0], roots[1]);
    assert.equal((await Promise.allSettled(roots.map(dir => lstat(dir)))).filter(s => s.status === 'fulfilled').length, 1);
  }
  assert.deepEqual(await owners[1].close(), []);
  for (const path of roots) await assert.rejects(lstat(path), { code: 'ENOENT' });
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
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

test('Chromium rechecks the private temporary directory after verifying the executable and before launch', async t => {
  if (process.platform !== 'linux') return;
  const saved = process.env.TMPDIR;
  const root = await mkdtemp(join(tmpdir(), 'chromium-handoff-'));
  t.after(async () => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(chromium, 'launch', async () => {
    throw new Error('Unexpected browser launch');
  });
  for (const build of ['chromium-headless', 'chromium-full']) {
    for (const change of ['replace', 'link', 'move', 'permissions']) {
      const parent = await mkdtemp(join(root, build + '-'));
      process.env.TMPDIR = parent;
      const owner = new ResourceScope();
      let path, failures;
      const recheck = () => {
        const [name] = readdirSync(parent);
        path = join(parent, name);
        if (change === 'permissions') return chmodSync(path, 0o755);
        renameSync(path, path + '.saved');
        if (change === 'replace') mkdirSync(path, { mode: 0o700 });
        if (change === 'link') symlinkSync(path + '.saved', path);
      };
      try {
        await assert.rejects(acquireBrowser(owner, 20, { ...files, build, recheck }, true, t.signal),
          { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
        assert.ok(path);
        assert.equal(chromium.launch.mock.callCount(), 0, build + ' ' + change);
      } finally { failures = await owner.close(); }
      assert.deepEqual(failures.map(f => f.resource), change === 'permissions' ? [] : ['chromium-temporary']);
      if (change === 'replace') assert.deepEqual(await readdir(path), []);
      if (change === 'link') assert.ok((await lstat(path)).isSymbolicLink());
      if (change === 'permissions') assert.deepEqual(await readdir(parent), []);
      else assert.deepEqual(await readdir(path + '.saved'), []);
    }
  }
});

test('Chromium honors cancellation during the final file check before starting the engine', async t => {
  const owner = new ResourceScope(), controller = new AbortController();
  const recheck = () => controller.abort();
  t.mock.method(chromium, 'launch', async () => { throw new Error('Unexpected launch'); });
  try {
    await assert.rejects(acquireBrowser(owner, 20, { ...files, recheck }, true, controller.signal),
      { code: 'CANCELLED' });
    assert.equal(chromium.launch.mock.callCount(), 0);
  } finally { assert.deepEqual(await owner.close(), []); }
});

test('Chromium closes an unclaimed browser if its temporary directory changes during launch', async t => {
  if (process.platform !== 'linux') return;
  const saved = process.env.TMPDIR;
  const root = await mkdtemp(join(tmpdir(), 'chromium-during-launch-'));
  t.after(async () => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await rm(root, { recursive: true, force: true });
  });
  for (const build of ['chromium-headless', 'chromium-full']) {
    for (const change of ['permissions', 'replace', 'close-fails']) {
      const owner = new ResourceScope(), events = [];
      const parent = await mkdtemp(join(root, build + '-'));
      process.env.TMPDIR = parent;
      let path, failures;
      const recheck = phase => events.push(phase ?? 'before-launch');
      t.mock.method(chromium, 'launch', async ({ env }) => {
        path = await realpath(env.TMPDIR);
        if (change === 'replace') {
          await rename(path, path + '.saved');
          await mkdir(path, { mode: 0o700 });
          await writeFile(join(path, 'other'), 'keep');
        } else chmodSync(path, 0o750);
        return { version: () => files.version, close: async () => {
          await new Promise(resolve => setImmediate(resolve));
          events.push('closed');
          if (change === 'close-fails') throw new Error('Close failed');
        } };
      });
      try {
        await assert.rejects(acquireBrowser(owner, 20, { ...files, build, recheck }, true, t.signal), error => {
          assert.equal(error.code, 'CAPABILITY_UNAVAILABLE');
          assert.equal(error.stage, 'browser_launch');
          assert.equal(error.cause instanceof AggregateError, change === 'close-fails');
          return true;
        });
        assert.deepEqual(events, ['before-launch', 'after-launch', 'closed']);
      } finally {
        chromium.launch.mock.restore();
        failures = await owner.close();
      }
      assert.deepEqual(events, ['before-launch', 'after-launch', 'closed']);
      assert.deepEqual(failures.map(f => f.resource), change === 'replace' ? ['chromium-temporary'] : []);
      if (change === 'replace') assert.equal(await readFile(join(path, 'other'), 'utf8'), 'keep');
      else assert.deepEqual(await readdir(parent), []);
    }
  }
});

test('Chromium keeps the original directory open through successful and failed launches', async t => {
  if (process.platform !== 'linux') return;
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const original = fs.open, pins = [];
  t.mock.method(fs, 'open', async (path, ...args) => {
    const handle = await original(path, ...args);
    if (String(path).includes('web-collector-chromium-')) pins.push(handle);
    return handle;
  });
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  for (const stage of ['after-handoff', 'during-launch', 'failed-launch']) {
    const scope = new ResourceScope();
    let scratch;
    const replace = async () => {
      await rmdir(scratch);
      await mkdir(scratch, { mode: 0o700 });
      await writeFile(join(scratch, 'other'), 'keep');
    };
    t.mock.method(chromium, 'launch', async ({ env }) => {
      scratch = env.TMPDIR;
      if (stage !== 'after-handoff') await replace();
      if (stage === 'failed-launch') throw new Error('Launch failed');
      return { version: () => files.version, close: async () => {} };
    });
    try {
      const job = acquireBrowser(scope, 20, files, true, new AbortController().signal);
      if (stage === 'after-handoff') {
        await job;
        await replace();
      } else await assert.rejects(job, { code: 'CAPABILITY_UNAVAILABLE' });
      const pin = pins.at(-1);
      const opened = pin && await pin.stat({ bigint: true });
      const failures = await scope.close();
      assert.equal(await readFile(join(scratch, 'other'), 'utf8'), 'keep');
      assert.deepEqual(failures.map(f => f.resource), ['chromium-temporary']);
      assert.equal(opened.nlink, 0n);
      assert.equal(pin.fd, -1);
      assert.equal(await scope.close(), failures);
    } finally {
      await scope.close();
      if (scratch) await rm(scratch, { recursive: true, force: true });
      chromium.launch.mock.restore();
    }
  }
  assert.equal(pins.length, 3);
});

test('Chromium refuses a new directory that appears during temporary file cleanup', async t => {
  if (process.platform !== 'linux') return;
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const original = fs.lstat, owner = new ResourceScope();
  let scratch, moved = false;
  t.mock.method(chromium, 'launch', async ({ env }) => {
    scratch = env.TMPDIR;
    await writeFile(join(scratch, 'fixture'), 'temporary');
    return { version: () => files.version, close: async () => {} };
  });
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await owner.close();
    if (scratch) for (const path of [scratch, scratch + '.old']) await rm(path, { recursive: true, force: true });
  });
  await acquireBrowser(owner, 20, files, true, new AbortController().signal);
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    const info = await original(path, ...args);
    if (path === scratch && !moved) {
      moved = true;
      await rename(scratch, scratch + '.old');
      await mkdir(scratch);
      await writeFile(join(scratch, 'fixture'), 'keep');
    }
    return info;
  });
  syncBuiltinESMExports();
  const failures = await owner.close();
  assert.ok(moved);
  assert.equal(await readFile(join(scratch, 'fixture'), 'utf8'), 'keep');
  assert.deepEqual(failures.map(f => f.resource), ['chromium-temporary']);
});

test('Chromium releases an unused temporary directory if opening it fails', async t => {
  if (process.platform !== 'linux') return;
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const open = fs.open, owner = new ResourceScope();
  let path;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (!String(file).includes('web-collector-chromium-')) return open(file, ...args);
    path = file;
    throw new Error('Cannot open temporary directory');
  });
  t.mock.method(chromium, 'launch', async () => { throw new Error('Unexpected launch'); });
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await owner.close();
  });
  syncBuiltinESMExports();
  await assert.rejects(acquireBrowser(owner, 20, files, true, new AbortController().signal), { code: 'CAPABILITY_UNAVAILABLE' });
  assert.deepEqual(await owner.close(), []);
  assert.equal(chromium.launch.mock.callCount(), 0);
  assert.ok(path);
  await assert.rejects(lstat(path), { code: 'ENOENT' });
});

test('Full Chromium keeps its singleton socket within the Linux byte limit in the selected temporary directory', async t => {
  if (process.platform !== 'linux') return;
  const root = await mkdtemp('/tmp/p26-');
  const saved = process.env.TMPDIR;
  t.after(async () => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await rm(root, { recursive: true, force: true });
  });
  const launches = [];
  t.mock.method(chromium, 'launch', async ({ env }) => {
    const path = env.TMPDIR;
    launches.push({ path, resolved: await realpath(path) });
    const file = join(path, 'fixture');
    await writeFile(file, 'owned');
    return { version: () => files.version, close: async () => assert.equal(await readFile(file, 'utf8'), 'owned') };
  });
  // mkdtemp adds six characters. Use multibyte names on both sides of 107 bytes.
  for (const [build, length] of [['chromium-full', 107], ['chromium-full', 108], ['chromium-headless', 108]]) {
    const prefix = join(root, '中文');
    const suffix = '/org.chromium.Chromium.XXXXXX/SingletonSocket';
    const padding = length - Buffer.byteLength(prefix + '/web-collector-chromium-XXXXXX' + suffix);
    const parent = prefix + 'x'.repeat(padding);
    await mkdir(parent, { recursive: true });
    process.env.TMPDIR = parent;
    const scope = new ResourceScope();
    try {
      await acquireBrowser(scope, 20, { ...files, build }, true, new AbortController().signal);
      const { path, resolved } = launches.at(-1);
      assert.ok(resolved.startsWith(parent + '/'));
      assert.equal(Buffer.byteLength(resolved + suffix), length);
      if (build === 'chromium-full') assert.ok(Buffer.byteLength(path + suffix) < 108);
      if (length === 107 || build === 'chromium-headless') assert.equal(path, resolved);
      assert.equal(process.env.TMPDIR, parent);
    } finally { assert.deepEqual(await scope.close(), []); }
    assert.deepEqual(await readdir(parent), []);
  }
});
