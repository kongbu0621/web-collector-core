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

  // All modes load the HTTP backend, including its static parser import.
  // Do not make the public SDK itself depend on a successful import.
  let parser = false;
  try { parser = typeof (await import('robots-parser')).default === 'function'; }
  catch { /* Keep the independently verified Impit path. */ }
  return { impitPath, parser };
}
