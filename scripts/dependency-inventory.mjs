// The checkout and the one-package consumer both use npm lockfileVersion 3.
// Each installation must agree with its own resolution, including nested copies.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeJson, readMetadata, validateBuild } from './install-browsers.mjs';

export const json = path => decodeJson(readFileSync(path), path);
const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest();
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const noticeName = /^(?:licen[cs]e|notice|copyright|copying|attribution|third[_. -]party)(?:[. _-]|$)/i;

// Keep nested notices with their owner. A nested installation has its own
// inventory row, even if it contains no separate licence file.
export function noticesFor(root) {
  const files = [];
  function walk(prefix) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      assert.ok(!entry.isSymbolicLink(), 'Linked installed entry: ' + path);
      if (entry.isDirectory()) {
        if (path !== 'node_modules') walk(path + '/');
      } else if (noticeName.test(entry.name)) {
        assert.ok(entry.isFile() && !path.includes('\\'), 'Invalid installed notice');
        const size = lstatSync(join(root, path)).size;
        assert.ok(size > 0 && size <= 5_000_000, 'Invalid notice size: ' + path);
        files.push(path);
      }
    }
  }
  walk('');
  return files.sort().map(name => ({ name, sha256: digest('sha256', readFileSync(join(root, name))).toString('hex') }));
}

function packageName(path) {
  const names = ('/' + path).split('/node_modules/');
  assert.equal(names.shift(), '', path);
  for (const name of names) assert.match(name, /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/, path);
  return names.at(-1);
}

function installedPaths(directory, packages, consumer) {
  const paths = new Set();
  const entries = path => {
    // A source checkout can share its top-level node_modules via a junction.
    // A fresh consumer must own that directory and all nested installations.
    if (consumer || path !== 'node_modules') assert.ok(lstatSync(join(directory, path)).isDirectory(), path);
    return readdirSync(join(directory, path), { withFileTypes: true }).filter(entry => {
      if (!consumer) return !entry.name.startsWith('.');
      // npm creates shims and a hidden lock, but no other hidden packages.
      return !(path.split('/').at(-1) === 'node_modules' && ((entry.name === '.bin' && entry.isDirectory()) ||
        (entry.name === '.package-lock.json' && entry.isFile())));
    }).map(entry => entry.name);
  };
  function visit(prefix) {
    const modules = prefix + 'node_modules';
    if (!lstatSync(join(directory, modules), { throwIfNoEntry: false })) return;
    for (const name of entries(modules)) {
      const names = name.startsWith('@') ? entries(modules + '/' + name).map(n => name + '/' + n) : [name];
      for (const child of names) {
        const path = modules + '/' + child;
        assert.ok(Object.hasOwn(packages, path), 'Unlisted installation: ' + path);
        assert.ok(lstatSync(join(directory, path)).isDirectory(), path);
        paths.add(path);
        visit(path + '/');
      }
    }
  }
  visit('');
  return paths;
}

// A scope is part of the package name, not a parent installation.
export const parentPackage = path => path.slice(0, Math.max(0, path.lastIndexOf('/node_modules/')));

// Resolve the nearest installed copy from the importing package.
export function dependencyPath(installed, parent, name) {
  let base = parent;
  while (true) {
    const path = (base ? base + '/' : '') + 'node_modules/' + name;
    if (installed.has(path)) return path;
    if (!base) return;
    base = parentPackage(base);
  }
}

// These are the stable numeric ranges in the reviewed manifests. A new range
// syntax needs review before approval. npm handles arbitrary new manifests.
function numeric(version) {
  const parts = version.split('.');
  if (parts.length !== 3 || parts.some(n => !/^(0|[1-9]\d*)$/.test(n) || !Number.isSafeInteger(Number(n)))) return null;
  return parts.map(Number);
}

function compare(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function matchesReviewedRange(version, spec) {
  const actual = numeric(version.replace(/\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/, ''));
  if (spec === '*') return actual !== null;
  const upper = /^< *(\d+\.\d+\.\d+)$/.exec(spec);
  if (upper) {
    const max = numeric(upper[1]);
    return max && !!actual && compare(actual, max) < 0;
  }
  const range = /^([~^])(\d+\.\d+\.\d+)$/.exec(spec);
  if (range) {
    const min = numeric(range[2]);
    if (!min) return null;
    if (!actual || compare(actual, min) < 0) return false;
    if (range[1] === '~') return actual[0] === min[0] && actual[1] === min[1];
    // Caret preserves the first nonzero component, including ^0.0.x.
    const fixed = min[0] ? 1 : min[1] ? 2 : 3;
    return min.slice(0, fixed).every((n, i) => actual[i] === n);
  }
  const bounds = /^>= *(\d+\.\d+\.\d+)(?: +< *(\d+\.\d+(?:\.\d+)?))?$/.exec(spec);
  if (!bounds) return null;
  const min = numeric(bounds[1]);
  const max = bounds[2] && numeric(bounds[2].split('.').length === 2 ? bounds[2] + '.0' : bounds[2]);
  if (!min || max === null) return null;
  return !!actual && compare(actual, min) >= 0 && (!max || compare(actual, max) < 0);
}

export function checkRequiredChildren(path, pin, resolve, { reviewed = false } = {}) {
  function checkVersion(name, spec, installed) {
    if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(spec)) {
      assert.equal(installed.version, spec, 'Exact dependency ' + name + ' of ' + path);
    } else {
      const valid = matchesReviewedRange(installed.version, spec);
      if (reviewed) assert.notEqual(valid, null, 'Unreviewed dependency range: ' + spec);
      assert.notEqual(valid, false, 'Dependency range ' + name + ' of ' + path + ' requires ' + spec);
    }
  }
  for (const [name, spec] of Object.entries(pin?.dependencies ?? {})) {
    if (Object.hasOwn(pin.optionalDependencies ?? {}, name)) continue;
    const installed = resolve(name);
    assert.ok(installed, 'Missing dependency ' + name + ' of ' + path);
    checkVersion(name, spec, installed);
  }
  // npm lets an optional declaration override a regular one. Only absence
  // is optional: an installed copy still has to satisfy the effective spec.
  for (const [name, spec] of Object.entries(pin?.optionalDependencies ?? {})) {
    const installed = resolve(name);
    if (installed) checkVersion(name, spec, installed);
  }
  for (const [name, spec] of Object.entries(pin?.peerDependencies ?? {})) {
    // npm gives an ordinary or optional dependency precedence for the same name.
    if (Object.hasOwn(pin.dependencies ?? {}, name) || Object.hasOwn(pin.optionalDependencies ?? {}, name)) continue;
    const installed = resolve(name);
    if (!installed && pin.peerDependenciesMeta?.[name]?.optional === true) continue;
    assert.ok(installed, 'Missing peer ' + name + ' of ' + path);
    // A peer belongs beside the importer or higher up. A private copy
    // shadows that peer even when both versions satisfy the range.
    assert.notEqual(installed.path, path + '/node_modules/' + name, 'Private peer ' + name + ' of ' + path);
    checkVersion(name, spec, installed);
  }
}

export function checkManifest(path, observed, expected) {
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta']) {
    const value = observed[key] === undefined ? {} : observed[key];
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), path + ' ' + key);
    assert.deepEqual(value, expected[key] === undefined ? {} : expected[key], path + ' ' + key);
  }
  for (const key of ['os', 'cpu', 'libc']) assert.deepEqual(observed[key], expected[key], path + ' ' + key);
}

export function verifyTree(directory, lock, project, tarball) {
  assert.equal(lock.lockfileVersion, 3);
  assert.ok([project.name, project.version, project.license].every(nonempty), 'Incomplete project identity');
  const { packages } = lock;
  const installed = installedPaths(directory, packages, Boolean(tarball));
  const root = tarball ? 'node_modules/' + project.name : '';
  const entry = packages[root];
  assert.ok(entry, 'Missing lock entry for ' + project.name);
  // The project is excluded from the dependency inventory. Check both
  // representations independently against the source before excluding it.
  checkManifest(root || project.name, entry, project);
  if (Object.hasOwn(entry, 'name')) assert.equal(entry.name, project.name, root);
  if (tarball) {
    assert.ok(installed.has(root), root);
    assert.equal(entry.integrity, 'sha512-' + digest('sha512', tarball).toString('base64'), root);
    const local = json(join(directory, root, 'package.json'));
    for (const key of ['name', 'version', 'license', 'dependencies']) assert.deepEqual(local[key], project[key], key);
    checkManifest(root, local, project);
  } else {
    assert.equal(lock.name, project.name);
    assert.equal(lock.version, project.version);
    assert.equal(entry.name, project.name);
  }
  assert.equal(entry.version, project.version);
  assert.equal(entry.license, project.license);
  for (const section of tarball ? ['dependencies'] : ['dependencies', 'devDependencies']) {
    assert.deepEqual(entry[section], project[section], section);
    for (const [name, version] of Object.entries(project[section])) {
      const path = dependencyPath(installed, root, name);
      assert.ok(path, 'Missing dependency ' + name + ' of ' + root);
      assert.equal(packages[path].version, version, path);
    }
  }
  const inventory = [];
  for (const [path, pin] of Object.entries(packages)) {
    if (!path || path === root) continue;
    const name = packageName(path);
    const parent = parentPackage(path);
    assert.ok(!parent || Object.hasOwn(packages, parent), 'Missing locked parent: ' + parent);
    const { version, license, integrity } = pin;
    if (Object.hasOwn(pin, 'name')) assert.equal(pin.name, name, path);
    if (Object.hasOwn(pin, 'optional')) assert.equal(typeof pin.optional, 'boolean', path);
    assert.ok(nonempty(version) && nonempty(license), path);
    assert.equal(new URL(pin.resolved).protocol, 'https:', path);
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path);
    assert.equal('sha512-' + Buffer.from(integrity.slice(7), 'base64').toString('base64'), integrity, path);
    if (installed.has(path)) {
      const local = json(join(directory, path, 'package.json'));
      assert.equal(local.name, name, path);
      assert.equal(local.version, version, path);
      assert.equal(local.license, license, path);
      checkManifest(path, local, pin);
      checkRequiredChildren(path, pin, child => {
        const target = dependencyPath(installed, path, child);
        return target && { path: target, version: packages[target].version };
      });
    } else assert.equal(pin.optional, true, 'Missing non-optional ' + path);
    inventory.push({ path, version, license, integrity, installed: installed.has(path) });
  }
  return inventory;
}

export function consumerReport(inventory, source) {
  const sorted = [...inventory].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const paths = new Set(sorted.map(row => row.path));
  const differences = [];
  for (const { path, version, license, integrity } of sorted) {
    const pin = source.packages[path];
    if (!pin || pin.version !== version || pin.license !== license || pin.integrity !== integrity)
      differences.push({ path, sourceVersion: pin?.version ?? null, version, license, integrity });
  }
  const sourceOnly = Object.keys(source.packages).filter(path => path && !paths.has(path)).sort();
  const omitted = sorted.filter(row => !row.installed).map(row => row.path);
  return { locked: sorted.length, installed: sorted.length - omitted.length, omitted,
    sha256: digest('sha256', JSON.stringify(sorted)).toString('hex'), differences, sourceOnly };
}

// This project's "files" entries are literal paths. Only the dependency
// tree directly under the installed project has its own inventory.
function projectFiles(root, paths) {
  const files = [];
  function visit(path) {
    const entry = lstatSync(join(root, path));
    if (entry.isDirectory()) {
      for (const name of readdirSync(join(root, path))) visit(path + '/' + name);
    } else {
      assert.ok(entry.isFile(), 'Installed project entry: ' + path);
      files.push(path);
    }
  }
  for (const path of paths) {
    assert.ok(path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\')),
      'Invalid project path');
    visit(path);
  }
  return files.sort();
}

function checkInstalledProject(checkout, installed, project) {
  const expected = projectFiles(checkout, ['package.json', ...project.files]);
  const actual = projectFiles(installed, readdirSync(installed).filter(name => name !== 'node_modules'));
  assert.deepEqual(actual, expected, 'Installed project files');
  for (const path of expected) {
    assert.ok(readFileSync(join(installed, path)).equals(readFileSync(join(checkout, path))),
      'Installed project file differs: ' + path);
  }
}

// The compact resolution report does not include resolved URLs or files.
// Check registry origins before projecting it and retain the observed files.
export function inspectConsumer(directory, lock, project, tarball, source, checkout = '.',
  catalog = json(join(checkout, 'docs/evidence/v01-consumer-notices.json'))) {
  const inventory = verifyTree(directory, lock, project, tarball);
  checkInstalledProject(checkout, join(directory, 'node_modules', project.name), project);
  const known = new Map(Object.values(source.packages).map(pin => [pin.integrity, pin]));
  for (const row of catalog.differences) known.set(row.integrity, catalog.manifests[row.path]);
  const consumerNotices = { platform: process.platform + '-' + process.arch, packages: {} };
  for (const { path, version, installed, integrity } of inventory) {
    if (known.has(integrity)) checkManifest(path, lock.packages[path], known.get(integrity));
    const name = packageName(path);
    const filename = name.split('/').at(-1) + '-' + version + '.tgz';
    assert.equal(lock.packages[path].resolved, 'https://registry.npmjs.org/' + name + '/-/' + filename,
      'Unexpected registry source: ' + path);
    if (installed) consumerNotices.packages[path] = noticesFor(join(directory, path));
  }
  return { consumerDependencies: consumerReport(inventory, source), consumerNotices };
}

export async function browserInventory(path, platform = 'linux-x64') {
  const { value: lock, bytes } = await readMetadata(path);
  assert.equal(lock.platform, platform);
  assert.deepEqual(Object.keys(lock.builds).sort(), ['camoufox', 'chromium-full', 'chromium-headless']);
  const artifacts = Object.entries(lock.builds).map(([name, build]) => {
    validateBuild(lock, name);
    assert.equal(new URL(build.url).protocol, 'https:', name);
    assert.match(build.archive_sha256, /^[a-f0-9]{64}$/, name);
    return { name, version: build.version, sha256: build.archive_sha256 };
  });
  return { browser_lock_sha256: digest('sha256', bytes).toString('hex'), external_browser_artifacts: artifacts };
}
