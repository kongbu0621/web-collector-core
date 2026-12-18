import { readFileSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { findPackageJSON, registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unchanged } from '../storage/file-resources.js';

// Node can cache both the package's exports and a link's original target
// even when only versions() has resolved the entry. Check the package via
// the importer's search path, independently of that cached entry URL.
type FileRevision = { path: string; revision: BigIntStats };
type EntryLink = { file: string; target: string };
let resolvedPackage: { manifest?: FileRevision; link?: EntryLink | null } | undefined;

// Only consider the root export and the conditions Node used for this import.
// An unrelated require or subpath export can point at the same initial file.
function* exportTargets(value: unknown, conditions: string[]): Generator<string> {
  if (typeof value === 'string') {
    if (value.startsWith('./')) yield value;
  } else if (Array.isArray(value)) {
    for (const item of value) yield* exportTargets(item, conditions);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value))
      if (key === 'default' || conditions.includes(key)) yield* exportTargets(item, conditions);
  }
}

// import.meta.resolve returns a canonical URL and can cache it. Keep the
// spelling that reached that exact file so we can follow links afresh.
// Node still chooses the entry, including legacy main and index fallbacks.
function traceEntry(file: string, metadata: string) {
  const pkg = JSON.parse(metadata) as { main?: unknown; exports?: unknown };
  const root = pkg.exports && typeof pkg.exports === 'object' && '.' in pkg.exports ? pkg.exports['.'] : pkg.exports;
  let conditions: string[] = [];
  const hook = root && typeof root === 'object' ? registerHooks({
    resolve(name, context, next) {
      if (name === 'impit' && context.parentURL === import.meta.url) conditions = context.conditions;
      return next(name, context);
    },
  }) : undefined;
  let path: string;
  try { path = fileURLToPath(import.meta.resolve('impit')); }
  finally { hook?.deregister(); }
  let target: string;
  try { target = realpathSync.native(path); }
  catch { return { path, link: null }; }
  const main = typeof pkg.main === 'string' ? pkg.main : undefined;
  const defaults = ['index.js', 'index.json', 'index.node'];
  const names = root != null ? exportTargets(root, conditions)
    : main ? [main, main + '.js', main + '.json', main + '.node', ...defaults.map(name => main + '/' + name), ...defaults]
    : defaults;
  for (const name of names) {
    try {
      const entry = root != null ? fileURLToPath(new URL(name, pathToFileURL(file))) : resolve(dirname(file), name);
      if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) continue;
      // Without a declared entry only trust a fallback that actually
      // matches Node's result. A sibling index.js can be a native helper.
      if (!main && root == null && realpathSync.native(entry) !== target) continue;
      return { path, link: { file: entry, target } };
    } catch { /* A fallback candidate can be absent. */ }
  }
  // Another importer may already have cached a target that is now gone.
  // Keep readable metadata even if the selected entry cannot be verified.
  return { path, link: !main && root == null ? { file: path, target } : null };
}

function resolveImpit(readMetadata = false) {
  const file = findPackageJSON('impit', import.meta.url);
  const revision = file && statSync(file, { bigint: true, throwIfNoEntry: false });
  const manifest = file && revision ? { path: realpathSync.native(file), revision } : undefined;
  const metadata = manifest && (readMetadata || !resolvedPackage)
    ? readFileSync(manifest.path, 'utf8').replace(/^\uFEFF/, '') : undefined;
  const entry = !resolvedPackage && file && metadata ? traceEntry(file, metadata)
    : { path: fileURLToPath(import.meta.resolve('impit')), link: undefined };
  resolvedPackage ??= { manifest, link: entry.link };
  const { manifest: previous, link } = resolvedPackage;
  const current = previous?.path === manifest?.path && unchanged(previous?.revision, manifest?.revision);
  return { path: entry.path, metadata, current, link };
}

export function impitPackageMetadata(): string | undefined {
  return resolveImpit(true).metadata;
}

// A second import can return the first module even if its entry has been
// replaced. Keep the revision from before that import, including for
// concurrent probes. Only a fresh process can verify a changed installation.
let loadedEntry: FileRevision | undefined;
function currentImpitEntry(): string | null {
  try {
    const { path, current, link } = resolveImpit();
    if (!current || link === null || (link && realpathSync.native(link.file) !== link.target)) return null;
    const revision = statSync(path, { bigint: true });
    if (!revision.isFile()) return null;
    loadedEntry ??= { path, revision };
    if (loadedEntry.path === path && unchanged(loadedEntry.revision, revision)) return path;
  } catch { /* The entry is missing or no longer resolvable. */ }
  return null;
}

export async function probeHttpDependencies() {
  let clientReady = false;
  if (currentImpitEntry() !== null) {
    try {
      const { Impit } = await import('impit');
      // A missing package main can fall back to the native index.js, which
      // exposes fetch but cannot normalize the header objects we pass to it.
      const client = new Impit({ ignoreTlsErrors: false, headers: {} });
      clientReady = typeof client.fetch === 'function';
    } catch { /* The native binding can be absent even with package metadata. */ }
  }
  const verifiedPath = () => clientReady ? currentImpitEntry() : null;

  // An importable factory can still return a policy without the methods
  // used by checkRobots and waitForPace. Parse an empty policy offline.
  let parser = false;
  try {
    const { default: parse } = await import('robots-parser');
    const policy = parse('https://collector-doctor.invalid/robots.txt', '');
    parser = typeof policy?.isAllowed === 'function' && typeof policy.getCrawlDelay === 'function';
  } catch { /* Keep the independently verified Impit path. */ }

  // Load the same module as collect() before creating or repairing a run.
  // Keep it lazy so a broken installation can still run doctor. Exercise
  // the default jar and HTML parser without starting a transport or proxy.
  let backend = false;
  if (clientReady && parser) {
    try {
      const { ImpitBackend, statusError, isChallenge } = await import('./impit.js');
      const { CookieJar } = await import('tough-cookie');
      const jar = new CookieJar();
      const api = ImpitBackend.prototype;
      backend = typeof ImpitBackend === 'function' && typeof api.start === 'function' && typeof api.close === 'function'
        && typeof api.fetch === 'function' && typeof api.ensureRobots === 'function' && typeof api.pace === 'function'
        && typeof jar.getCookieString === 'function' && typeof jar.setCookie === 'function'
        && typeof statusError === 'function' && !isChallenge('', 'text/html');
    } catch { /* Only report the failed prerequisite, never loader errors or paths. */ }
  }
  return { verifiedPath, parser, backend };
}
