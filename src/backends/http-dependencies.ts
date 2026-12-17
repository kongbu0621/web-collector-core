import { fileURLToPath } from 'node:url';

// Resolve from the HTTP backend's directory. A copy visible to core/ or
// Crawlee need not be the one that impit.ts imports.
export function impitEntryPoint(): string {
  return fileURLToPath(import.meta.resolve('impit'));
}

export async function probeHttpDependencies() {
  let impitPath: string | null = null;
  try {
    const { Impit } = await import('impit');
    const client = new Impit({ ignoreTlsErrors: false });
    if (typeof client.fetch === 'function') impitPath = impitEntryPoint();
  } catch { /* The native binding can be absent even with package metadata. */ }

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
  if (impitPath && parser) {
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
  return { impitPath, parser, backend };
}
