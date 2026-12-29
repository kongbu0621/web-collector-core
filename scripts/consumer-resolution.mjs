// Shared by the installed package checks, archive review and CI replay.
// Archive manifests are data. No installed package is loaded by this module.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkManifest, checkRequiredChildren, consumerReport, dependencyPath, json, parentPackage } from './dependency-inventory.mjs';

export const consumerPlatforms = Object.freeze(['linux-x64', 'linux-arm64', 'win32-x64']);

export function resolutionContext(lock, { differences, manifests }) {
  assert.deepEqual(Object.keys(manifests).sort(), differences.map(d => d.path).sort());
  const known = new Map();
  for (const [path, pin] of Object.entries(lock.packages)) {
    if (path) known.set(pin.integrity, { ...pin, name: path.split('node_modules/').at(-1) });
  }
  for (const pin of differences) {
    const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta, os, cpu, libc } = manifests[pin.path];
    if (!known.has(pin.integrity)) known.set(pin.integrity, {
      ...pin, dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta,
      os, cpu, libc, name: pin.path.split('node_modules/').at(-1),
    });
  }
  return { lock, known, identities: new Map() };
}

// Match npm's platform lists. An explicit exclusion takes precedence, and
// a list containing only exclusions allows every other value.
function matchesPlatform(values, target) {
  if (values === undefined) return true;
  assert.ok(Array.isArray(values) && values.length && values.every(v => typeof v === 'string' && v),
    'Invalid platform selector');
  if (!target || values.includes('!' + target)) return false;
  return (values.length === 1 && values[0] === 'any') || values.includes(target) ||
    values.every(v => v.startsWith('!'));
}

export function appliesTo(pin, platform) {
  const [os, cpu] = platform.split('-');
  return matchesPlatform(pin.os, os) && matchesPlatform(pin.cpu, cpu) &&
    matchesPlatform(pin.libc, os === 'linux' ? 'glibc' : undefined);
}

// Resolve the installed copy, including a scoped package nested under the
// consumer. A lock entry omitted on this platform cannot satisfy an import.
function resolveInstalled(installed, parent, name) {
  return installed.get(dependencyPath(installed, parent, name));
}

// A platform binary can be relocated by npm. Resolve from the actual loader,
// including a nearer copy that might shadow the correct top-level version.
function checkPlatformChildren(installed, path, pin, lock, platform) {
  for (const [name, version] of Object.entries(pin?.optionalDependencies ?? {})) {
    const binary = lock.packages['node_modules/' + name];
    if (!binary || binary.version !== version || !(binary.os || binary.cpu || binary.libc)) continue;
    if (!appliesTo(binary, platform)) continue;
    const actual = resolveInstalled(installed, path, name);
    assert.ok(actual && actual.version === version, 'Missing or changed native dependency: ' + name + ' of ' + path);
  }
}

function checkConsumerTree(inventory, { lock, known, identities, live }, platform) {
  const root = 'node_modules/' + lock.name;
  const locked = new Set(inventory.map(row => row.path));
  const installed = new Map(inventory.filter(row => row.installed).map(row => [row.path, row]));
  const direct = Object.entries(lock.packages[''].dependencies);
  for (const [name, version] of direct) {
    const actual = resolveInstalled(installed, root, name);
    const pin = lock.packages['node_modules/' + name];
    assert.ok(actual && actual.version === version && actual.integrity === pin.integrity &&
      actual.license === pin.license, 'Missing or changed direct dependency: ' + name);
  }

  // For identical tarballs we know which imports must be resolvable even
  // after npm relocates a package. Only the live installer has the complete
  // dependency graph of newly resolved transitive versions.
  for (const { path, version, license, integrity, installed: present } of inventory) {
    assert.notEqual(path, root, 'Consumer inventory includes the project itself');
    assert.match(path, /^node_modules\//);
    const names = path.slice('node_modules/'.length).split('/node_modules/');
    for (const name of names) assert.match(name, /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/, path);
    assert.ok([version, license].every(s => typeof s === 'string' && s.trim()), path);
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path);
    assert.equal('sha512-' + Buffer.from(integrity.slice(7), 'base64').toString('base64'), integrity, path);
    const pin = known.get(integrity);
    if (pin) assert.ok(pin.name === names.at(-1) && pin.version === version && pin.license === license,
      'Inconsistent metadata for locked tarball: ' + path);
    if (!pin) {
      // Unknown bytes still have a single package identity across all jobs.
      const identity = { name: names.at(-1), version, license };
      if (identities.has(integrity)) assert.deepEqual(identity, identities.get(integrity), 'Conflicting archive identity');
      else identities.set(integrity, identity);
    }
    if (platform && pin) assert.equal(present, appliesTo(pin, platform), 'Different optional platform packages: ' + path);
    // An omitted subtree still has to be connected in the lock. A visible
    // child additionally needs a visible parent, except for the project.
    const parent = parentPackage(path);
    assert.ok(!parent || parent === root || (present ? installed : locked).has(parent),
      'Missing consumer parent: ' + parent);
  }
  for (const [path, row] of installed) {
    const pin = known.get(row.integrity);
    if (platform) checkPlatformChildren(installed, path, pin, lock, platform);
    checkRequiredChildren(path, pin, name => resolveInstalled(installed, path, name), { reviewed: !live });
  }
  return direct.length;
}

export function consumerPins(deps, lock) {
  const pins = new Map(Object.entries(lock.packages));
  pins.delete('');
  for (const path of deps.sourceOnly) pins.delete(path);
  for (const pin of deps.differences) pins.set(pin.path, pin);
  return pins;
}

export function consumerInventory(deps, lock) {
  const pins = consumerPins(deps, lock);
  const omitted = new Set(deps.omitted);
  return Array.from(pins, ([path, { version, license, integrity }]) =>
    ({ path, version, license, integrity, installed: !omitted.has(path) }));
}

// Replay the consumer's delta against the checkout lock. An empty or edited
// differences list must not hide a different installation behind the same hash.
export function verifyResolution(deps, platform, context) {
  if (platform !== undefined) assert.ok(consumerPlatforms.includes(platform), 'Unsupported consumer platform');
  const { lock } = context;
  const inventory = consumerInventory(deps, lock);
  assert.deepEqual(deps, consumerReport(inventory, lock));
  return checkConsumerTree(inventory, context, platform);
}

// The installer has the actual lock, including the dependencies of new
// tarballs. Only a reviewed catalogue can approve those bytes for release.
export function installedConsumerReport(inventory, source, packages, platform) {
  assert.ok(consumerPlatforms.includes(platform), 'Unsupported consumer platform');
  const deps = consumerReport(inventory, source);
  const catalog = json(new URL('../docs/evidence/v01-consumer-notices.json', import.meta.url));
  const context = resolutionContext(source, catalog);
  // A consumer lock and its on-disk manifest can agree with one another
  // while contradicting the reviewed archive, even after npm relocates it.
  for (const { path, integrity } of inventory) {
    const pin = packages[path];
    assert.equal(pin?.integrity, integrity, path);
    const reference = context.known.get(integrity);
    if (reference) checkManifest(path, pin, reference);
    else context.known.set(integrity, { ...pin, name: path.split('node_modules/').at(-1) });
  }
  verifyResolution(deps, platform, { ...context, live: true });
  return deps;
}

// review-archives.py supplies only metadata from integrity-checked archives.
// Require an explicit result so that a skipped validation cannot write a catalogue.
if (import.meta.main) {
  const { lock, deps, manifests, platform } = JSON.parse(readFileSync(0, 'utf8'));
  assert.ok(consumerPlatforms.includes(platform));
  const context = resolutionContext(lock, { differences: deps.differences, manifests });
  verifyResolution(deps, platform, context);
  process.stdout.write('OK');
}
