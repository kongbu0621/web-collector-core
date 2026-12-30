// Shared by the installed package checks, archive review and CI replay.
// Archive manifests are data. No installed package is loaded by this module.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appliesTo, checkDeclarations, checkManifest, checkRequiredChildren, consumerReport,
  dependencyEdges, dependencyPath, json, ordinaryDependencies, packageName, parentPackage } from './dependency-inventory.mjs';

export { appliesTo };
export const consumerPlatforms = Object.freeze(['linux-x64', 'linux-arm64', 'win32-x64']);

export function resolutionContext(lock, { differences, manifests }) {
  assert.deepEqual(Object.keys(manifests).sort(), differences.map(d => d.path).sort());
  const known = new Map();
  for (const [path, pin] of Object.entries(lock.packages)) {
    if (path) known.set(pin.integrity, { ...pin, name: packageName(path) });
  }
  for (const pin of differences) {
    const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta, os, cpu, libc } = manifests[pin.path];
    if (!known.has(pin.integrity)) known.set(pin.integrity, {
      ...pin, dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta,
      os, cpu, libc, name: packageName(pin.path),
    });
  }
  return { lock, known, identities: new Map() };
}

// An incompatible child removes its required importers up to the first
// optional edge. Their private and hoisted dependencies may disappear too.
export function platformOmissions(pins, platform, known, project) {
  const root = project ? 'node_modules/' + project.name : '';
  const paths = [...pins.keys()].filter(Boolean).sort();
  const excluded = new Set();
  const manifests = new Map();
  for (const path of paths) {
    const pin = pins.get(path);
    const manifest = known ? known.get(pin.integrity) : pin;
    manifests.set(path, manifest);
    if (manifest && !appliesTo(manifest, platform)) excluded.add(path);
  }
  if (!excluded.size) return excluded;
  manifests.set(root, project ? project.packages[''] : pins.get(''));

  const imports = new Map(), requiredBy = new Map();
  function link(graph, from, to) {
    if (!graph.has(from)) graph.set(from, new Set());
    graph.get(from).add(to);
  }
  for (const [path, pin] of manifests) {
    // A nested installation also requires its physical parent. The project
    // itself is never pruned. Its required imports are checked separately.
    if (path !== root) link(requiredBy, parentPackage(path), path);
    for (const { name, optional } of dependencyEdges(pin)) {
      const child = dependencyPath(pins, path, name);
      if (!child) continue;
      link(imports, path, child);
      if (!optional && path !== root) link(requiredBy, child, path);
    }
    if (!path) for (const name of Object.keys(pin?.devDependencies ?? {})) {
      const child = dependencyPath(pins, path, name);
      if (child) link(imports, path, child);
    }
  }

  function expand(graph, reachable, skip) {
    for (const path of reachable) {
      for (const next of graph.get(path) ?? []) if (!skip?.has(next)) reachable.add(next);
    }
    return reachable;
  }
  expand(requiredBy, excluded);
  // Keep every shared copy (including cycles) reachable from a surviving
  // importer. An unrelated lock entry is never grounds for an omission.
  const branch = expand(imports, new Set(excluded));
  const retained = new Set([...manifests.keys()].filter(path => !branch.has(path)));
  expand(imports, retained, excluded);
  const omitted = new Set();
  for (const path of paths) {
    if ((branch.has(path) && !retained.has(path)) || omitted.has(parentPackage(path))) omitted.add(path);
  }
  return omitted;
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

function checkConsumerTree(inventory, { lock, known, identities, live }, platform, omitted) {
  const root = 'node_modules/' + lock.name;
  const locked = new Set(inventory.map(row => row.path));
  const installed = new Map(inventory.filter(row => row.installed).map(row => [row.path, row]));
  const project = lock.packages[''];
  checkDeclarations(root, project);
  if (platform) assert.ok(appliesTo(project, platform), 'Incompatible project platform');
  const direct = ordinaryDependencies(project);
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
    const name = packageName(path);
    assert.ok([version, license].every(s => typeof s === 'string' && s.trim()), path);
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path);
    assert.equal('sha512-' + Buffer.from(integrity.slice(7), 'base64').toString('base64'), integrity, path);
    const pin = known.get(integrity);
    if (pin) assert.ok(pin.name === name && pin.version === version && pin.license === license,
      'Inconsistent metadata for locked tarball: ' + path);
    if (!pin) {
      // Unknown bytes still have a single package identity across all jobs.
      const identity = { name, version, license };
      if (identities.has(integrity)) assert.deepEqual(identity, identities.get(integrity), 'Conflicting archive identity');
      else identities.set(integrity, identity);
    }
    // An omitted subtree still has to be connected in the lock. A visible
    // child additionally needs a visible parent, except for the project.
    const parent = parentPackage(path);
    assert.ok(!parent || parent === root || (present ? installed : locked).has(parent),
      'Missing consumer parent: ' + parent);
    if (platform && pin) {
      const parentInstalled = !parent || parent === root || installed.has(parent);
      assert.equal(present, !omitted.has(path) && parentInstalled, 'Different optional platform packages: ' + path);
    }
  }
  function checkImports(path, pin) {
    if (platform) checkPlatformChildren(installed, path, pin, lock, platform);
    checkRequiredChildren(path, pin, name => resolveInstalled(installed, path, name), { reviewed: !live });
  }
  checkImports(root, project);
  for (const [path, row] of installed) checkImports(path, known.get(row.integrity));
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
  const omitted = platform && platformOmissions(consumerPins(deps, lock), platform, context.known, lock);
  return checkConsumerTree(inventory, context, platform, omitted);
}

// The installer has the actual lock, including the dependencies of new
// tarballs. Only a reviewed catalogue can approve those bytes for release.
export function installedConsumerReport(inventory, source, packages, platform,
  catalog = json(new URL('../docs/evidence/v01-consumer-notices.json', import.meta.url))) {
  assert.ok(consumerPlatforms.includes(platform), 'Unsupported consumer platform');
  const deps = consumerReport(inventory, source);
  const context = resolutionContext(source, catalog);
  // A consumer lock and its on-disk manifest can agree with one another
  // while contradicting the reviewed archive, even after npm relocates it.
  for (const { path, integrity } of inventory) {
    const pin = packages[path];
    assert.equal(pin?.integrity, integrity, path);
    const reference = context.known.get(integrity);
    if (reference) checkManifest(path, pin, reference);
    else {
      checkDeclarations(path, pin);
      context.known.set(integrity, { ...pin, name: packageName(path) });
    }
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
  if (process.argv[2] === '--omissions') {
    const omitted = platformOmissions(consumerPins(deps, lock), platform, context.known, lock);
    process.stdout.write(JSON.stringify([...omitted]));
  } else {
    verifyResolution(deps, platform, context);
    process.stdout.write('OK');
  }
}
