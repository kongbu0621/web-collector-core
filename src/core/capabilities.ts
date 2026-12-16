import { createRequire, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CollectorError } from '../contracts/errors.js';
import { browserFileResolver, readBrowserLock } from '../backends/browser-files.js';
import { impitEntryPoint, probeHttpDependencies } from '../backends/http-dependencies.js';
import { probeDataDirectory } from '../storage/run-store.js';
import { probeBrowser } from './doctor-probe.js';
const require = createRequire(import.meta.url);
const packageVersion = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;

function validPackageVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = packageVersion.exec(value);
  // Leading zeroes are allowed in build metadata and alphanumeric labels,
  // but not in numeric pre-release identifiers.
  return match !== null && !match[1]?.split('.').some(part => /^0\d+$/.test(part));
}

// Crawlee dynamically imports its native client from the storage package.
// require.resolve can select a different export. Node 24 needs a synchronous
// resolver hook to change the parent URL without an experimental CLI flag.
function storageNativeEntry(): string {
  const parentURL = import.meta.resolve('@crawlee/fs-storage');
  const name = '@crawlee/fs-storage-native';
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === name && context.parentURL === import.meta.url)
        return next(specifier, { ...context, parentURL });
      return next(specifier, context);
    },
  });
  // No import or await while the hook is registered.
  try { return import.meta.resolve(name); }
  finally { hook.deregister(); }
}

function entryPoint(name: string): string {
  if (name === 'impit') return impitEntryPoint();
  if (name === '@crawlee/fs-storage-native') return fileURLToPath(storageNativeEntry());
  return require.resolve(name);
}

export function versions(): Record<string, string> {
  const result: Record<string, string> = { node: process.version };
  for (const name of ['@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio', 'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax']) {
    result[name] = 'unavailable';
    try {
      let directory = dirname(entryPoint(name));
      while (true) {
        try {
          const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
          if (pkg?.name === name) {
            // These values also enter the v4 run_started event and binding.
            if (validPackageVersion(pkg.version))
              result[name] = pkg.version;
            break;
          }
        } catch { /* Some packages export their entry point, but not package.json. */ }
        const parent = dirname(directory); if (parent === directory) break; directory = parent;
      }
    } catch { /* Keep a truthful missing-version marker. */ }
  }
  return result;
}

export async function runtimeAvailability() {
  const { impitPath, parser } = await probeHttpDependencies();
  let storage = false;
  try {
    const { FileSystemStorageBackend } = await import('@crawlee/fs-storage');
    // The wrapper alone loads successfully even without the native binding.
    const native = await import(storageNativeEntry());
    storage = typeof FileSystemStorageBackend === 'function'
      && typeof FileSystemStorageBackend.prototype?.createRequestQueueBackend === 'function'
      && typeof FileSystemStorageBackend.prototype.teardown === 'function'
      && typeof native.FileSystemRequestQueueClient?.open === 'function';
  } catch { /* Native backend unavailable. */ }
  let scheduler = false;
  try {
    const { Configuration, RequestQueue, CriticalError } = await import('@crawlee/core');
    const { BasicCrawler } = await import('@crawlee/basic');
    await import('./crawler-services.js');
    scheduler = typeof Configuration === 'function' && typeof CriticalError === 'function'
      && typeof RequestQueue?.open === 'function' && typeof BasicCrawler === 'function'
      && typeof BasicCrawler.prototype?.run === 'function' && typeof BasicCrawler.prototype.addRequests === 'function'
      && typeof BasicCrawler.prototype.stop === 'function' && typeof BasicCrawler.prototype.destroy === 'function';
  } catch { /* Keep the other diagnostics available. */ }
  const node = Number(process.versions.node.split('.')[0]) === 24;
  // Browser runs also use Impit for policy requests. A successful launch
  // remains useful evidence even when collection would fail preflight.
  const prerequisite = !node ? 'Node 24 is required.' : !storage ? 'Crawlee file storage is unavailable.'
    : !scheduler ? 'Crawlee scheduler is unavailable.'
    : impitPath === null ? 'Impit or its native binding is unavailable.'
    : !parser ? 'The HTTP backend requires robots-parser.' : null;
  return { node, storage, impitPath, prerequisite };
}

export async function capabilities(options: { data_dir?: string; browser_manifest?: string } = {}) {
  // Capture both paths once before yielding. A bad option only affects
  // its own diagnostic, and must not redirect a later write probe.
  let dataDir: string | undefined, manifest: string | undefined;
  let writable: boolean | null = null;
  try { dataDir = options.data_dir; } catch { writable = false; }
  try { manifest = options.browser_manifest; } catch { /* Report both browsers unavailable. */ }
  const { node, storage, impitPath, prerequisite } = await runtimeAvailability();
  const installed = versions();
  let resolveBrowser: ReturnType<typeof browserFileResolver> | undefined;
  let lockCleanupFailed = false;
  try { resolveBrowser = browserFileResolver(manifest, await readBrowserLock()); }
  catch (error) { lockCleanupFailed = error instanceof CollectorError && error.code === 'STORAGE_ERROR'; }
  const reason = prerequisite ?? (resolveBrowser ? null : lockCleanupFailed
    ? 'Browser build lock cleanup failed.' : 'Browser build lock is unavailable for the run binding.');
  const unavailable = (cleanupFailed: boolean) => ({
    available: false, launch_verified: false, request_guard_verified: false, version: null, path: null,
    reason: cleanupFailed
      ? 'Local browser diagnostic cleanup failed; no download attempted.'
      : 'Pinned files, native libraries, or browser launch unavailable; no download attempted.',
  });
  const browsers: Record<string, { available: boolean; launch_verified: boolean; request_guard_verified: boolean; version: string | null; path: string | null; reason: string | null }> = {};
  for (const backend of ['chromium', 'camoufox'] as const) {
    if (!resolveBrowser) { browsers[backend] = unavailable(lockCleanupFailed); continue; }
    try {
      const files = await resolveBrowser(backend);
      const result = await probeBrowser(files);
      browsers[backend] = result.verified
        ? { available: reason === null, launch_verified: true, request_guard_verified: true, version: files.version, path: files.executable, reason }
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
      impit: { version: installed.impit === 'unavailable' ? null : installed.impit ?? null, path: impitPath, available: reason === null, reason },
      chromium: browsers.chromium!,
      camoufox: browsers.camoufox!,
    }, features: { multi_source: true, bounded_evidence: true, session_expiry: true, http_methods: ['GET', 'HEAD', 'POST'], local_credential_grants: true, camoufox_page_binding_ack: true, source_adapter_plugins: true, adapter_api_version: '1', adapter_worker_is_security_sandbox: false, feed_formats: ['rss2', 'atom1'], cleanup_preview: true, cleanup_execution: process.platform === 'linux', source_retention: true, link_discovery: true, pagination: true, export_formats: ['jsonl', 'json', 'csv'], resume: true, pause: true, http_redirect_policy_before_send: true, https_redirect_policy_before_send: true, auto: true, sessions: true, cloud_fallback: false } };
}
