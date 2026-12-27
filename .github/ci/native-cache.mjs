import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decodeJson } from '../../scripts/install-browsers.mjs';

// Repeating the manifest alone would also pass after a fresh extraction.
// Give the second install no archives and compare the actual cached files.
export function checkCacheReuse(node, installer, cache, lock) {
  const path = join(cache, 'manifest.json');
  const bytes = readFileSync(path);
  const manifest = decodeJson(bytes, 'installed manifest', false);
  const paths = [];
  const directories = new Set();
  for (const [backend, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    const entry = lock.builds[build];
    const directory = join(cache, build + '-' + entry.version);
    assert.ok(isDeepStrictEqual(manifest[backend], { build, directory }), 'Unexpected browser cache location');
    directories.add(directory);
    const names = new Set(Object.keys(entry.files));
    if (backend === 'camoufox' && entry.version.includes('-')) names.add('version.json');
    for (const file of names) {
      const parts = file.split('/');
      let parent = directory;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        directories.add(parent);
      }
      paths.push(join(directory, file));
    }
  }
  const parents = () => Array.from(directories, path => {
    const info = lstatSync(path, { bigint: true });
    assert.ok(info.isDirectory(), 'Changed browser directories on reuse');
    return [info.dev, info.ino];
  });
  const revisions = () => paths.map(path => {
    const info = lstatSync(path, { bigint: true });
    assert.ok(info.isFile());
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs];
  });
  const original = parents(), before = revisions();
  const empty = join(cache, 'empty archives');
  mkdirSync(empty);
  node([installer, '--cache-dir', cache, '--archive-dir', empty]);
  assert.ok(bytes.equals(readFileSync(path)), 'Changed browser manifest on reuse');
  assert.ok(isDeepStrictEqual(original, parents()), 'Changed browser directories on reuse');
  assert.ok(isDeepStrictEqual(before, revisions()), 'Changed browser files on reuse');
  return bytes;
}

// Exercise both lock failures with a real manifest. A plain doctor invocation
// cannot demonstrate that either browser survives an unreadable HTTP lock.
export function checkLockIsolation(installed, root, manifest, healthy) {
  const copy = join(root, 'diagnostic');
  const native = 'browser-locks/' + process.platform + '-' + process.arch + '.json';
  const common = join(copy, 'browsers.lock.json');
  cpSync(join(installed, 'dist'), join(copy, 'dist'), { recursive: true });
  cpSync(join(installed, 'package.json'), join(copy, 'package.json'));
  mkdirSync(join(copy, 'browser-locks'));
  function diagnose() {
    const result = spawnSync(process.execPath, [join(copy, 'dist/cli/index.js'), 'doctor', '--browser-manifest', manifest],
      { cwd: root, timeout: 120000, killSignal: 'SIGKILL', windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.status, 2);
    return decodeJson(result.stdout, 'diagnostic report', false).backends;
  }
  // A matching build in the common file makes an unintended fallback visible.
  cpSync(join(installed, native), common);
  const missingNative = diagnose();
  assert.equal(missingNative.impit.available, true);
  for (const name of ['chromium', 'camoufox']) {
    const backend = missingNative[name];
    assert.ok(backend.available === false && backend.launch_verified === false && backend.request_guard_verified === false &&
      backend.path === null && backend.version === null, 'Missing native lock must disable ' + name);
  }
  cpSync(join(installed, native), join(copy, native));
  writeFileSync(common, Buffer.from([0xff]));
  const missingCommon = diagnose();
  assert.equal(missingCommon.impit.available, false);
  assert.match(missingCommon.impit.reason, /lock is unavailable/);
  for (const name of ['chromium', 'camoufox']) {
    assert.equal(healthy.backends[name].available, true);
    assert.ok(isDeepStrictEqual(missingCommon[name], healthy.backends[name]), 'HTTP lock changed ' + name + ' diagnostic');
  }
}
