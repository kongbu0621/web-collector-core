import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { probeDataDirectory } from '../storage/run-store.js';
const require = createRequire(import.meta.url);
export function versions(): Record<string, string> {
  const result: Record<string, string> = { node: process.version };
  for (const name of ['@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio', 'zod']) {
    result[name] = 'unavailable';
    try {
      let directory = dirname(require.resolve(name));
      while (true) {
        try { const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name: string; version: string };
          if (pkg.name === name) { result[name] = pkg.version; break; }
        } catch { /* Some packages export their entry point, but not package.json. */ }
        const parent = dirname(directory); if (parent === directory) break; directory = parent;
      }
    } catch { /* Keep a truthful missing-version marker. */ }
  }
  return result;
}
export async function capabilities(options: { data_dir?: string } = {}) {
  let impit = false;
  try { const { Impit } = await import('impit'); new Impit({ ignoreTlsErrors: false }); impit = true; } catch { /* Report unavailable without downloading. */ }
  let storage = false;
  try { await import('@crawlee/fs-storage'); storage = true; } catch { /* Native backend unavailable. */ }
  const node = Number(process.versions.node.split('.')[0]) === 24;
  let writable: boolean | null = null;
  if (options.data_dir) { try { await probeDataDirectory(options.data_dir); writable = true; } catch { writable = false; } }
  return { schema_version: '1', milestone: 'S1', platform: process.platform, architecture: process.arch,
    node_supported: node, versions: versions(), storage_available: storage, data_directory: { checked: writable !== null, writable },
    backends: {
      impit: { available: impit && storage && node, reason: impit && storage && node ? null : 'Node 24 or required native dependencies are unavailable.' },
      chromium: { available: false, reason: 'Not implemented in S1; required for S2.' },
      camoufox: { available: false, reason: 'Not implemented in S1; required for S2.' },
    }, features: { resume: false, auto: false, sessions: false, cloud_fallback: false } };
}
