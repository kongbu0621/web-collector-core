// Shared by the installed package checks, archive review and CI replay.
// Archive manifests are data. No installed package is loaded by this module.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appliesTo, checkArchiveIdentity, checkDeclarations, checkRequiredChildren, consumerDelta, consumerReport,
  dependencyEdges, dependencyPath, json, ordinaryDependencies, packageName, parentPackage,
  registerArchive, reviewedArchives } from './dependency-inventory.mjs';

export { appliesTo };
export const consumerPlatforms = Object.freeze(['linux-x64', 'linux-arm64', 'win32-x64']);

export function resolutionContext(lock, catalog) {
  const known = reviewedArchives(lock, catalog);
  const sourcePins = new Map(Object.entries(lock.packages));
  const sourcePaths = new Map();
  for (const path of sourcePins.keys()) {
    if (!path) continue;
    const name = packageName(path);
    if (!sourcePaths.has(name)) sourcePaths.set(name, []);
    sourcePaths.get(name).push(path);
  }
  return { lock, known, sourcePins, sourcePaths, identities: new Map() };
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

// Follow common imports in both trees. A hoisted consumer copy can serve
// several source paths, so visit pairs (including cycles), not paths alone.
function pairedImports(installed, root, { known, sourcePins }) {
  const origins = new Map([[root, new Set([''])]]);
  const pending = [[root, '']];
  for (const [path, original] of pending) {
    const pin = path === root ? sourcePins.get('') : known.get(installed.get(path).integrity);
    const previous = new Set(Array.from(dependencyEdges(sourcePins.get(original)), edge => edge.name));
    for (const { name } of dependencyEdges(pin)) {
      if (!previous.has(name)) continue;
      const child = dependencyPath(installed, path, name);
      const source = dependencyPath(sourcePins, original, name);
      if (!child || !source || origins.get(child)?.has(source)) continue;
      if (!origins.has(child)) origins.set(child, new Set());
      origins.get(child).add(source);
      pending.push([child, source]);
    }
  }
  return origins;
}

// Use the source loader's platform targets but the active loader's version
// constraints. The latter are checked by checkRequiredChildren below.
function checkPlatformChildren(installed, path, pin, sourcePins, original, platform) {
  const previous = sourcePins.get(original)?.optionalDependencies ?? {};
  const current = pin.optionalDependencies ?? {};
  for (const name of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const binary = resolveInstalled(sourcePins, original, name);
    if (!binary || !(binary.os || binary.cpu || binary.libc)) continue;
    if (binary.version !== previous[name] && binary.version !== current[name]) continue;
    if (!appliesTo(binary, platform)) continue;
    const spec = current[name] ?? pin.dependencies?.[name] ?? pin.peerDependencies?.[name];
    const actual = resolveInstalled(installed, path, name);
    assert.ok(spec && actual, 'Missing native dependency: ' + name + ' of ' + path);
    if (spec === binary.version)
      assert.equal(actual.version, spec, 'Changed native dependency: ' + name + ' of ' + path);
  }
}

function checkConsumerTree(inventory, context, platform, omitted) {
  const { lock, known, identities, live, sourcePins, sourcePaths } = context;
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
  for (const row of inventory) {
    const { path, version, license, integrity, installed: present } = row;
    assert.notEqual(path, root, 'Consumer inventory includes the project itself');
    const name = checkArchiveIdentity(path, row);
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
  let paired;
  function originals(path, pin) {
    if (path === root) return [''];
    const paths = sourcePaths.get(pin.name);
    if (!pin.optionalDependencies && !paths?.some(p => sourcePins.get(p).optionalDependencies)) return [];
    if (!paths) return [path];
    if (paths.length === 1) return paths;
    // A different version may now occupy the same directory. Prefer the
    // actual archive, then the importing branches for an upgraded loader.
    const exact = paths.filter(p => sourcePins.get(p).integrity === pin.integrity);
    if (exact.length) return exact;
    paired ??= pairedImports(installed, root, context);
    // With no common importer, retain all candidate requirements rather
    // than choosing an arbitrary copy by lockfile order.
    return paired.get(path) ?? paths;
  }
  function checkImports(path, pin) {
    if (platform && pin) {
      for (const original of originals(path, pin)) {
        checkPlatformChildren(installed, path, pin, sourcePins, original, platform);
      }
    }
    checkRequiredChildren(path, pin, name => resolveInstalled(installed, path, name), { reviewed: !live });
  }
  checkImports(root, project);
  for (const [path, row] of installed) checkImports(path, known.get(row.integrity));
  return direct.length;
}

export function consumerPins({ sourceOnly, differences }, lock) {
  assert.ok(Array.isArray(sourceOnly) && Array.isArray(differences), 'Invalid consumer delta');
  const pins = new Map(Object.entries(lock.packages));
  pins.delete('');
  for (const path of sourceOnly) pins.delete(path);
  for (const pin of differences) pins.set(pin.path, pin);
  // Map operations alone silently discard duplicate, overlapping or stale entries.
  assert.deepEqual({ sourceOnly, differences }, consumerDelta(pins, lock), 'Noncanonical consumer delta');
  return pins;
}

function inventoryFromPins(pins, omitted) {
  return Array.from(pins, ([path, { version, license, integrity }]) =>
    ({ path, version, license, integrity, installed: !omitted.has(path) }));
}

export function consumerInventory(deps, lock) {
  return inventoryFromPins(consumerPins(deps, lock), new Set(deps.omitted));
}

// A host can legitimately omit another platform's binary. Removing its
// lock entry altogether would make the shared catalogue unusable there.
// These projections check reachability only, never replace a real receipt.
export function checkPortableResolution(catalog, context) {
  const pins = consumerPins(catalog, context.lock);
  for (const [path, pin] of pins) {
    assert.ok(context.known.has(pin.integrity), 'Missing reviewed archive: ' + path);
  }
  for (const platform of consumerPlatforms) {
    const omitted = platformOmissions(pins, platform, context.known, context.lock);
    checkConsumerTree(inventoryFromPins(pins, omitted), context, platform, omitted);
  }
}

// Replay the consumer's delta against the checkout lock. An empty or edited
// differences list must not hide a different installation behind the same hash.
export function verifyResolution(deps, platform, context) {
  if (platform !== undefined) assert.ok(consumerPlatforms.includes(platform), 'Unsupported consumer platform');
  const { lock } = context;
  const pins = consumerPins(deps, lock);
  const inventory = inventoryFromPins(pins, new Set(deps.omitted));
  assert.deepEqual(deps, consumerReport(inventory, lock));
  const omitted = platform && platformOmissions(pins, platform, context.known, lock);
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
    registerArchive(context.known, path, pin);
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
    checkPortableResolution(deps, context);
    process.stdout.write('OK');
  }
}
