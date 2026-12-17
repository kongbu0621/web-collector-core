import { statSync, type BigIntStats } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { unchanged } from '../storage/file-resources.js';

// Resolve from the HTTP backend's directory. A copy visible to core/ or
// Crawlee need not be the one that impit.ts imports.
export function impitEntryPoint(): string {
  return fileURLToPath(import.meta.resolve('impit'));
}

// A second import can return the first module even if its entry has been
// replaced. Keep the revision from before that import, including for
// concurrent probes. Only a fresh process can verify a changed installation.
let loadedEntry: { path: string; revision: BigIntStats } | undefined;
function currentImpitEntry(): string | null {
  try {
    const path = impitEntryPoint();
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
