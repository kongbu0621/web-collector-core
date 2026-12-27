import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { browserFiles } from '../../dist/backends/browser-files.js';
import { checkCacheReuse } from './native-cache.mjs';

// Use a standalone installer and an entirely local warm cache. The locked
// nested file keeps the same bytes and file identity through each move.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'native 缓存-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'pkg'), cache = join(root, 'cache'), archives = join(root, 'empty');
  const script = join(pkg, 'scripts/install-browsers.mjs'), manifest = join(cache, 'manifest.json');
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(archives);
  copyFileSync('scripts/install-browsers.mjs', script);
  const platform = process.platform + '-' + process.arch, builds = {};
  for (const [build, names] of [
    ['chromium-headless', ['chrome-headless-shell.exe', 'libEGL.dll', 'libGLESv2.dll']],
    ['camoufox', ['camoufox.exe', 'mozglue.dll', 'xul.dll', 'components/nested/resource.dll']],
  ]) {
    const files = {};
    for (const name of names) {
      const path = join(cache, build + '-1', name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, name, { mode: 0o700 });
      files[name] = createHash('sha256').update(name).digest('hex');
    }
    builds[build] = { version: '1', executable: names[0], files };
  }
  const lock = JSON.stringify({ schema_version: '1', platform, builds });
  const filename = ['win32-x64', 'linux-arm64'].includes(platform) ? 'browser-locks/' + platform + '.json' : 'browsers.lock.json';
  mkdirSync(join(pkg, 'browser-locks'));
  writeFileSync(join(pkg, filename), lock);
  const node = args => execFileSync(process.execPath, args, { stdio: 'pipe', timeout: 15000 });
  const install = (prefix = []) => node([...prefix, script, '--cache-dir', cache, '--archive-dir', archives]);
  install();
  const resolve = backend => browserFiles(manifest, backend, lock);
  return { root, directory: join(cache, 'camoufox-1'), manifest, install, resolve, node, script, cache,
    lock: JSON.parse(lock), lockPath: join(pkg, filename) };
}

test('Installer and runtime verify every JSON file key including __proto__', async t => {
  const { directory, manifest, install, lock, lockPath } = fixture(t);
  const entry = lock.builds.camoufox;
  const path = join(directory, '__proto__');
  const sha = createHash('sha256').update('v1').digest('hex');
  const pin = digest => {
    entry.files = { ...entry.files, ['__proto__']: digest };
    writeFileSync(lockPath, JSON.stringify(lock));
  };
  const resolve = () => browserFiles(manifest, 'camoufox', readFileSync(lockPath, 'utf8'));
  const reject = async () => {
    const before = readFileSync(manifest);
    assert.throws(install);
    assert.deepEqual(readFileSync(manifest), before);
    await assert.rejects(resolve(), { code: 'CAPABILITY_UNAVAILABLE' });
    (await browserFiles(manifest, 'chromium', JSON.stringify(lock))).recheck();
  };
  pin(sha);
  await reject();
  writeFileSync(path, 'v2');
  await reject();
  writeFileSync(path, 'v1');
  pin(null);
  await reject();
  pin(sha);
  install();
  const files = await resolve();
  files.recheck();
  files.recheck('after-launch');
  renameSync(path, path + '.original');
  writeFileSync(path, 'v1');
  assert.throws(() => files.recheck());
  assert.throws(() => files.recheck('after-launch'));
  (await resolve()).recheck();
});

test('Browser locations must be absolute without depending on the working drive', async t => {
  const { cache, directory, manifest, lock, node, script } = fixture(t);
  const original = readFileSync(manifest);
  const input = JSON.parse(original);
  const invalid = path => process.platform === 'win32'
    ? [path.slice(2), path.slice(2).replaceAll('\\', '/'), path.slice(0, 2) + path.slice(3)]
    : [path.slice(1)];
  for (const path of invalid(cache)) {
    assert.throws(() => node([script, '--cache-dir', path, '--archive-dir', cache]), /ABSOLUTE_DIRECTORY/);
    assert.throws(() => node([script, '--cache-dir', cache, '--archive-dir', path]), /ABSOLUTE_DIRECTORY/);
    assert.deepEqual(readFileSync(manifest), original);
  }
  const resolve = path => browserFiles(path, 'camoufox', JSON.stringify(lock));
  for (const path of invalid(manifest)) await assert.rejects(resolve(path), { code: 'CAPABILITY_UNAVAILABLE' });
  for (const path of invalid(directory)) {
    input.camoufox.directory = path;
    writeFileSync(manifest, JSON.stringify(input));
    await assert.rejects(resolve(manifest), { code: 'CAPABILITY_UNAVAILABLE' });
  }
  writeFileSync(manifest, original);
  (await resolve(manifest)).recheck();
});

test('Native cache refuses linked build and resource directories before manifest publication', t => {
  for (const part of ['', 'components', 'components/nested']) {
    const { root, directory, manifest, install } = fixture(t);
    const path = join(directory, part), saved = join(root, 'original');
    renameSync(path, saved);
    symlinkSync(saved, path, 'junction');
    writeFileSync(manifest, 'previous');
    assert.throws(install, /Unsafe browser cache entry/);
    assert.equal(readFileSync(manifest, 'utf8'), 'previous');
  }
});

test('Browser preflight and rechecks reject directory substitutions with unchanged pinned files', async t => {
  for (const part of ['', 'components', 'components/nested']) {
    const { root, directory, resolve } = fixture(t);
    const good = await resolve('chromium'), files = await resolve('camoufox');
    const path = join(directory, part), saved = join(root, 'original');
    renameSync(path, saved);
    symlinkSync(saved, path, 'junction');
    assert.throws(() => files.recheck());
    assert.throws(() => files.recheck('after-launch'));
    await assert.rejects(resolve('camoufox'), { code: 'CAPABILITY_UNAVAILABLE' });
    good.recheck();
    (await resolve('chromium')).recheck();
  }
});

test('Browser rechecks bind the original parent even when the same subtree is moved back', async t => {
  const { root, directory, resolve } = fixture(t);
  const files = await resolve('camoufox');
  const parent = join(directory, 'components'), saved = join(root, 'original');
  renameSync(parent, saved);
  mkdirSync(parent);
  renameSync(join(saved, 'nested'), join(parent, 'nested'));
  assert.throws(() => files.recheck());
  (await resolve('camoufox')).recheck();
});

test('Installer rechecks resource parents before publishing the final browser manifest', t => {
  const { root, directory, manifest, install } = fixture(t);
  const hook = join(root, 'late-change.mjs');
  writeFileSync(manifest, 'previous');
  writeFileSync(hook, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, join } from 'node:path';
    const write = fs.writeFile;
    fs.writeFile = async (path, ...args) => {
      await write(path, ...args);
      if (basename(path) !== 'manifest.json') return;
      const parent = join(${JSON.stringify(directory)}, 'components');
      const saved = join(${JSON.stringify(root)}, 'original');
      await fs.rename(parent, saved);
      await fs.mkdir(parent);
      await fs.rename(join(saved, 'nested'), join(parent, 'nested'));
    };
    syncBuiltinESMExports();
  `);
  assert.throws(() => install(['--import', pathToFileURL(hook).href]), /Unsafe browser cache entry/);
  assert.equal(readFileSync(manifest, 'utf8'), 'previous');
});

test('Offline cache verification detects replaced files even with the same bytes and manifest', t => {
  for (const replace of [false, true]) {
    const { root, node, script, cache, directory, lock } = fixture(t);
    const verify = () => checkCacheReuse(args => {
      node(args);
      if (replace) {
        const resource = join(directory, 'components/nested/resource.dll');
        const saved = join(root, 'saved.dll');
        renameSync(resource, saved);
        copyFileSync(saved, resource);
      }
    }, script, cache, lock);
    if (replace) assert.throws(verify, /Changed browser files on reuse/);
    else verify();
  }
});

test('Offline cache verification detects a new parent holding the same pinned subtree', t => {
  for (const link of [false, true]) {
    const { root, node, script, cache, directory, lock } = fixture(t);
    const parent = join(directory, 'components'), saved = join(root, 'original');
    assert.throws(() => checkCacheReuse(args => {
      node(args);
      renameSync(parent, saved);
      if (link) symlinkSync(saved, parent, 'junction');
      else {
        mkdirSync(parent);
        renameSync(join(saved, 'nested'), join(parent, 'nested'));
      }
    }, script, cache, lock), /Changed browser directories on reuse/);
  }
});
