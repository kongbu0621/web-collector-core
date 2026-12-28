// Only new A07 outputs are subject to these checks. Archived offline inputs
// are read in place. Never let a new report change the package it describes.
import assert from 'node:assert/strict';
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

function outsideCheckout(path) {
  assert.ok(isAbsolute(path) && resolve(path) === path);
  const rel = relative(realpathSync.native('.'), path);
  assert.ok(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep));
}

function directory(path) {
  assert.equal(realpathSync.native(path), path);
  const info = lstatSync(path, { bigint: true });
  assert.ok(info.isDirectory());
  accessSync(path, constants.W_OK | constants.X_OK);
  return info;
}

function checkLocation(path, dataDir) {
  outsideCheckout(path);
  // Writing inside either tree could make the very next replay fail.
  const first = relative(dataDir, path).split(sep)[0];
  assert.ok(first && !['practice-policy', 'runs'].includes(process.platform === 'win32' ? first.toLowerCase() : first));
  assert.ok(!lstatSync(path, { throwIfNoEntry: false }));
}

// The parent can change during collection or replay. Recheck its identity
// and keep exclusive creation as the final no-overwrite check.
function writer(path, checkData) {
  const parent = dirname(path);
  const original = directory(parent);
  function check() {
    checkData?.();
    const current = directory(parent);
    assert.ok(current.dev === original.dev && current.ino === original.ino);
    assert.ok(!lstatSync(path, { throwIfNoEntry: false }));
  }
  check();
  return { check, write(bytes) {
    check();
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  } };
}

export function prepareOutput(path, dataDir) {
  checkLocation(path, realpathSync.native(dataDir));
  return writer(path);
}

export function prepareLive(path, report) {
  outsideCheckout(path);
  checkLocation(report, path);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (dirname(report) !== path) directory(dirname(report));
    directory(dirname(path));
    mkdirSync(path, { mode: 0o700 });
  }
  const original = directory(path);
  assert.equal(readdirSync(path).length, 0);
  return writer(report, () => {
    const current = directory(path);
    assert.ok(current.dev === original.dev && current.ino === original.ino);
    if (process.platform !== 'win32')
      assert.ok(current.uid === BigInt(process.getuid()) && (current.mode & 0o077n) === 0n);
  });
}
