// These checks apply to the disposable one-package project used for qualification.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { consumerInventory, installedConsumerReport } from './consumer-resolution.mjs';
import { checkInstalledNotices, noticesByIntegrity, readConsumerCatalog } from './dependency-notices.mjs';
import { inspectConsumer, json } from './dependency-inventory.mjs';

const empty = { private: true, type: 'module' };
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function manifest(path) {
  assert.ok(stat(path)?.isFile(), 'Expected regular npm metadata');
  return json(path);
}

function readLock(path) {
  const lock = manifest(path);
  assert.equal(lock.lockfileVersion, 3);
  assert.ok(!Object.hasOwn(lock, 'dependencies'), 'Unexpected legacy dependencies in v3 lock');
  assert.ok(lock.packages && typeof lock.packages === 'object' && !Array.isArray(lock.packages));
  return lock;
}

// npm emits three launchers on Windows. Check their quoted relative targets
// without depending on a specific version of the surrounding cmd-shim code.
export function windowsLaunchers(bin) {
  const hash = createHash('sha256');
  for (const ext of ['.cmd', '.ps1', '']) {
    const path = join(bin, 'web-collector' + ext);
    assert.ok(stat(path)?.isFile(), 'Missing installed command');
    const bytes = readFileSync(path);
    const base = ext === '.cmd' ? '%dp0%' : '$basedir';
    const text = bytes.toString('utf8').replaceAll('\\', '/');
    const args = ext === '.cmd' ? '%*' : ext === '.ps1' ? '$args' : '"$@"';
    const targets = [...text.matchAll(/"(%dp0%|\$basedir)\/\.\.\/([^"\r\n]+)"([^\r\n]*)/g)];
    assert.ok(targets.length && targets.every(([, dir, target, tail]) =>
      dir === base && target === 'web-collector-core/dist/cli/index.js' && tail.trim() === args),
      'Invalid Windows command target or arguments');
    hash.update(createHash('sha256').update(bytes).digest());
  }
  return hash.digest('hex');
}

// The visible lock includes incompatible optional packages, the hidden lock
// only records installed copies. Both must describe the same local archive.
export function checkInstall(root, archive, project, lock, owners) {
  const modules = join(root, 'node_modules');
  const path = 'node_modules/' + project.name;
  const spec = 'file:' + relative(root, archive).split(sep).join('/');
  const dependencies = { [project.name]: spec };
  assert.ok(isDeepStrictEqual(manifest(join(root, 'package.json')), { ...empty, dependencies }),
    'Consumer manifest differs');
  assert.ok(isDeepStrictEqual(lock.packages[''], { dependencies }), 'Consumer lock root differs');
  assert.equal(lock.packages[path].resolved, spec, 'Consumer archive differs');
  const hidden = readLock(join(modules, '.package-lock.json'));
  const installed = Object.fromEntries([path, ...Object.keys(owners)].map(p => [p, lock.packages[p]]));
  assert.ok(isDeepStrictEqual(hidden.packages, installed), 'Hidden installation lock differs');
  const bin = join(modules, '.bin');
  assert.ok(stat(bin)?.isDirectory(), 'Missing command directory');
  const command = join(bin, 'web-collector');
  if (process.platform === 'win32') return windowsLaunchers(bin);
  assert.ok(stat(command)?.isSymbolicLink(), 'Missing installed command');
  assert.equal(realpathSync(command), realpathSync(join(root, path, 'dist/cli/index.js')));
  accessSync(command, constants.X_OK);
}

export function consumerVerifier(root, archive, bytes) {
  const project = json('package.json');
  const context = readConsumerCatalog();
  const { lock: source, catalog } = context;
  const notices = noticesByIntegrity(context);
  let initial, commands;
  return () => {
    assert.ok(stat(archive)?.isFile() && readFileSync(archive).equals(bytes), 'Consumer tarball changed');
    const lock = readLock(join(root, 'package-lock.json'));
    const report = inspectConsumer(root, lock, project, bytes, source, '.', catalog);
    const inventory = consumerInventory(report.consumerDependencies, source);
    assert.deepEqual(installedConsumerReport(inventory, source, lock.packages, report.consumerNotices.platform, catalog),
      report.consumerDependencies);
    checkInstalledNotices(inventory, report.consumerNotices.packages, notices);
    const current = checkInstall(root, archive, project, lock, report.consumerNotices.packages);
    commands ??= current;
    assert.equal(current, commands, 'Installed commands changed');
    initial ??= lock;
    assert.ok(isDeepStrictEqual(lock, initial), 'Consumer lock changed');
    return report;
  };
}

export function checkUninstalled(root) {
  assert.ok(isDeepStrictEqual(manifest(join(root, 'package.json')), empty), 'Consumer manifest not restored');
  const lock = readLock(join(root, 'package-lock.json'));
  assert.ok(isDeepStrictEqual(lock.packages, {}) || isDeepStrictEqual(lock.packages, { '': {} }),
    'Residual consumer lock entries');
  const modules = join(root, 'node_modules');
  const directory = stat(modules);
  if (!directory) return;
  assert.ok(directory.isDirectory(), 'Linked module directory');
  for (const name of readdirSync(modules)) {
    const path = join(modules, name);
    if (name === '.package-lock.json') {
      assert.deepEqual(Object.keys(readLock(path).packages), [], 'Residual hidden lock entries');
    } else {
      // npm can leave empty scope and shim directories after removing every package.
      assert.ok((name === '.bin' || name.startsWith('@')) && stat(path)?.isDirectory() &&
        readdirSync(path).length === 0, 'Residual consumer installation');
    }
  }
}

// Include directories and permissions, and keep raw journal and session
// contents out of assertion diagnostics. All writers must have exited.
export function dataDigest(root) {
  assert.ok(stat(root)?.isDirectory(), 'Expected consumer data directory');
  const hash = createHash('sha256');
  function visit(path) {
    const full = join(root, path);
    const entry = lstatSync(full);
    assert.ok(entry.isDirectory() || entry.isFile(), 'Unexpected consumer data entry');
    const content = entry.isFile() ? createHash('sha256').update(readFileSync(full)).digest('hex') : null;
    hash.update(JSON.stringify([path, entry.mode, content]));
    if (entry.isDirectory()) for (const name of readdirSync(full).sort()) visit(join(path, name));
  }
  visit('');
  return hash.digest('hex');
}
