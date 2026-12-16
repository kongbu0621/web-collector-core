import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CollectorError } from '../contracts/errors.js';
import { browserFileResolver } from '../backends/browser-files.js';
import { probeDataDirectory } from '../storage/run-store.js';
import { probeBrowser } from './doctor-probe.js';
const require = createRequire(import.meta.url);
export function versions(): Record<string, string> {
  const result: Record<string, string> = { node: process.version };
  for (const name of ['@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio', 'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax']) {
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
export async function capabilities(options: { data_dir?: string; browser_manifest?: string } = {}) {
  // Capture both paths once before yielding. A bad option only affects
  // its own diagnostic, and must not redirect a later write probe.
  let dataDir: string | undefined, manifest: string | undefined;
  let writable: boolean | null = null;
  try { dataDir = options.data_dir; } catch { writable = false; }
  try { manifest = options.browser_manifest; } catch { /* Report both browsers unavailable. */ }
  const resolveBrowser = browserFileResolver(manifest);
  let impitPath: string | null = null;
  try { const { Impit } = await import('impit'); new Impit({ ignoreTlsErrors: false }); impitPath = require.resolve('impit'); } catch { /* Report unavailable without downloading. */ }
  const impit = impitPath !== null, installed = versions();
  let storage = false;
  try { await import('@crawlee/fs-storage'); storage = true; } catch { /* Native backend unavailable. */ }
  const node = Number(process.versions.node.split('.')[0]) === 24;
  const unavailable = (cleanupFailed: boolean) => ({
    available: false, launch_verified: false, request_guard_verified: false, version: null, path: null,
    reason: cleanupFailed
      ? 'Local browser diagnostic cleanup failed; no download attempted.'
      : 'Pinned files, native libraries, or browser launch unavailable; no download attempted.',
  });
  const browsers: Record<string, { available: boolean; launch_verified: boolean; request_guard_verified: boolean; version: string | null; path: string | null; reason: string | null }> = {};
  for (const backend of ['chromium', 'camoufox'] as const) {
    try {
      const files = await resolveBrowser(backend);
      const result = await probeBrowser(files);
      browsers[backend] = result.verified
        ? { available: node && storage, launch_verified: true, request_guard_verified: true, version: files.version, path: files.executable, reason: node && storage ? null : 'Node 24 or storage dependency is unavailable.' }
        : unavailable(result.cleanup_failed);
    } catch (error) {
      browsers[backend] = unavailable(error instanceof CollectorError && error.code === 'STORAGE_ERROR');
    }
  }
  if (dataDir !== undefined) {
    try { await probeDataDirectory(dataDir); writable = true; } catch { writable = false; }
  }
  return { schema_version: '4', milestone: 'v0.1 development', platform: process.platform, architecture: process.arch,
    node_supported: node, versions: installed, storage_available: storage, data_directory: { checked: writable !== null, writable },
    backends: {
      impit: { version: installed.impit === 'unavailable' ? null : installed.impit, path: impitPath, available: impit && storage && node, reason: impit && storage && node ? null : 'Node 24 or required native dependencies are unavailable.' },
      chromium: browsers.chromium!,
      camoufox: browsers.camoufox!,
    }, features: { multi_source: true, bounded_evidence: true, session_expiry: true, http_methods: ['GET', 'HEAD', 'POST'], local_credential_grants: true, camoufox_page_binding_ack: true, source_adapter_plugins: true, adapter_api_version: '1', adapter_worker_is_security_sandbox: false, feed_formats: ['rss2', 'atom1'], cleanup_preview: true, cleanup_execution: process.platform === 'linux', source_retention: true, link_discovery: true, pagination: true, export_formats: ['jsonl', 'json', 'csv'], resume: true, pause: true, http_redirect_policy_before_send: true, https_redirect_policy_before_send: true, auto: true, sessions: true, cloud_fallback: false } };
}
