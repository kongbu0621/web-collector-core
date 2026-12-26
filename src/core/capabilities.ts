import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUniqueJson } from '../adapters/plain-json.js';
import { CollectorError } from '../contracts/errors.js';
import { browserFileResolver, readBrowserLock, type BrowserFiles } from '../backends/browser-files.js';
import { launcherAvailable } from '../backends/browser-launch.js';
import { impitPackageMetadata, probeHttpDependencies } from '../backends/http-dependencies.js';
import { probeDataDirectory } from '../storage/run-store.js';
import { probeBrowser } from './doctor-probe.js';
const packageVersion = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;

function validPackageVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = packageVersion.exec(value);
  // Leading zeroes are allowed in build metadata and alphanumeric labels,
  // but not in numeric pre-release identifiers.
  return match !== null && !match[1]?.split('.').some(part => /^0\d+$/.test(part));
}

// Use the caller's ESM conditions. require.resolve can select a different
// export or reject an import-only dependency. Node 24 needs a synchronous
// resolver hook to change the parent URL without an experimental CLI flag.
function resolveFrom(name: string, parentURL: string): string {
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

function manifestVersion(name: string, metadata: string): string | undefined {
  const pkg = parseUniqueJson(metadata) as { name?: unknown; version?: unknown } | null;
  if (pkg?.name === undefined) return undefined;
  return pkg.name === name && validPackageVersion(pkg.version) ? pkg.version : 'unavailable';
}

function packageVersionAt(name: string, entry: string): string {
  // Some ESM builds put a type-only package.json next to the entry.
  // Never borrow a version from the application outside node_modules.
  let directory = dirname(entry);
  while (basename(directory) !== 'node_modules') {
    const parent = dirname(directory);
    if (basename(parent) === 'node_modules' && basename(directory).startsWith('@')) break;
    try {
      const version = manifestVersion(name, readFileSync(join(directory, 'package.json'), 'utf8'));
      if (version !== undefined) return version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
    }
    if (parent === directory) break;
    directory = parent;
  }
  return 'unavailable';
}

export function versions(): Record<string, string> {
  const result: Record<string, string> = { node: process.version };
  function record(name: string, parent: string | null = import.meta.url): string | null {
    result[name] = 'unavailable';
    if (parent === null) return null;
    try {
      const url = parent === import.meta.url ? import.meta.resolve(name) : resolveFrom(name, parent);
      result[name] = packageVersionAt(name, fileURLToPath(url));
      return url;
    } catch { return null; }
  }
  // v4 has one slot per dependency. Resolve each from its consumer and
  // reuse the selected parent URL for its transitive native dependency.
  const local = (path: string) => new URL(path, import.meta.url).href;
  record('@crawlee/basic');
  const storage = record('@crawlee/fs-storage');
  record('@crawlee/fs-storage-native', storage);
  // An exported file can have its own nested manifest or link into another
  // package. Bind the version of the package selected by the HTTP backend.
  try {
    const metadata = impitPackageMetadata();
    result.impit = metadata ? manifestVersion('impit', metadata) ?? 'unavailable' : 'unavailable';
  }
  catch { result.impit = 'unavailable'; }
  record('cheerio', local('../adapters/extract.js'));
  record('zod', local('../contracts/schemas.js'));
  record('playwright', local('../backends/browser-launch.js'));
  const camoufox = record('camoufox-js', local('../backends/camoufox-options-worker.js'));
  record('better-sqlite3', camoufox);
  record('tough-cookie', local('../storage/session-store.js'));
  record('sax', local('../adapters/feed.js'));
  return result;
}

export async function runtimeAvailability() {
  const { verifiedPath, parser, backend } = await probeHttpDependencies();
  let storage = false;
  try {
    const { FileSystemStorageBackend } = await import('@crawlee/fs-storage');
    // The wrapper alone loads successfully even without the native binding.
    const native = await import(resolveFrom('@crawlee/fs-storage-native', import.meta.resolve('@crawlee/fs-storage')));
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
  function check() {
    const impitPath = verifiedPath();
    const prerequisite = !node ? 'Node 24 is required.' : !storage ? 'Crawlee file storage is unavailable.'
      : !scheduler ? 'Crawlee scheduler is unavailable.'
      : impitPath === null ? 'Impit or its native binding is unavailable.'
      : !parser ? 'The HTTP backend requires robots-parser.'
      : !backend ? 'The HTTP backend or its dependencies are unavailable.' : null;
    return { impitPath, prerequisite };
  }
  return { node, storage, check };
}

// A successful launch probe does not load the page collection adapter.
// Keep it optional for HTTP runs and resolve it only for a selected browser.
export async function browserRuntime(backend: BrowserFiles['backend']) {
  try {
    const { BrowserBackend } = await import('../backends/browser.js');
    if (typeof BrowserBackend === 'function' && typeof BrowserBackend.prototype?.fetch === 'function'
      && typeof BrowserBackend.prototype.close === 'function' && await launcherAvailable(backend))
      return { BrowserBackend, reason: null };
  } catch { /* Do not expose local loader errors or dependency paths. */ }
  return { BrowserBackend: null, reason: 'The browser collection backend or its dependencies are unavailable.' };
}

export async function capabilities(options: { data_dir?: string; browser_manifest?: string } = {}) {
  // Capture both paths once before yielding. A bad option only affects
  // its own diagnostic, and must not redirect a later write probe.
  let dataDir: string | undefined, manifest: string | undefined;
  let writable: boolean | null = null;
  try { dataDir = options.data_dir; } catch { writable = false; }
  try { manifest = options.browser_manifest; } catch { /* Report both browsers unavailable. */ }
  const { node, storage, check } = await runtimeAvailability();
  // Match runtimeSnapshot for each mode. A shared file has one read and
  // one cleanup outcome, while a distinct native lock only gates browsers.
  const common = readBrowserLock(false);
  const [httpLock, browserLock] = await Promise.allSettled([common, readBrowserLock(true, common)]);
  const resolveBrowser = browserLock.status === 'fulfilled' ? browserFileResolver(manifest, browserLock.value) : undefined;
  const cleanupFailed = (lock: PromiseSettledResult<string>) =>
    lock.status === 'rejected' && lock.reason instanceof CollectorError && lock.reason.code === 'STORAGE_ERROR';
  const unavailable = (cleanupFailed: boolean) => ({
    available: false, launch_verified: false, request_guard_verified: false, version: null, path: null,
    reason: cleanupFailed
      ? 'Local browser diagnostic cleanup failed; no download attempted.'
      : 'Pinned files, native libraries, or browser launch unavailable; no download attempted.',
  });
  const browsers: Record<string, { available: boolean; launch_verified: boolean; request_guard_verified: boolean; version: string | null; path: string | null; reason: string | null }> = {};
  const verified: { files: BrowserFiles; reason: string | null }[] = [];
  for (const backend of ['chromium', 'camoufox'] as const) {
    if (!resolveBrowser) { browsers[backend] = unavailable(cleanupFailed(browserLock)); continue; }
    try {
      const files = await resolveBrowser(backend);
      const result = await probeBrowser(files);
      if (result.verified) verified.push({ files, reason: check().prerequisite ?? (await browserRuntime(backend)).reason });
      else browsers[backend] = unavailable(result.cleanup_failed);
    } catch (error) {
      browsers[backend] = unavailable(error instanceof CollectorError && error.code === 'STORAGE_ERROR');
    }
  }
  if (dataDir !== undefined) {
    try { await probeDataDirectory(dataDir); writable = true; } catch { writable = false; }
  }
  // A browser or write probe can outlast a package update. Read versions
  // and recheck the verified paths together, without another await.
  const installed = versions();
  const { impitPath, prerequisite } = check();
  const reason = prerequisite ?? (httpLock.status === 'fulfilled' ? null : cleanupFailed(httpLock)
    ? 'Browser build lock cleanup failed.' : 'Browser build lock is unavailable for the run binding.');
  for (const { files, reason: browserReason } of verified) {
    try {
      files.recheck?.('after-launch');
      const reason = prerequisite ?? browserReason;
      browsers[files.backend] = { available: reason === null, launch_verified: true, request_guard_verified: true, version: files.version, path: files.executable, reason };
    } catch { browsers[files.backend] = unavailable(false); }
  }
  return { schema_version: '4', milestone: 'v0.1 development', platform: process.platform, architecture: process.arch,
    node_supported: node, versions: installed, storage_available: storage, data_directory: { checked: writable !== null, writable },
    backends: {
      impit: { version: installed.impit === 'unavailable' ? null : installed.impit ?? null, path: impitPath, available: reason === null, reason },
      chromium: browsers.chromium!,
      camoufox: browsers.camoufox!,
    }, features: { multi_source: true, bounded_evidence: true, session_expiry: true, http_methods: ['GET', 'HEAD', 'POST'], local_credential_grants: true, camoufox_page_binding_ack: true, source_adapter_plugins: true, adapter_api_version: '1', adapter_worker_is_security_sandbox: false, feed_formats: ['rss2', 'atom1'], cleanup_preview: true, cleanup_execution: process.platform === 'linux', source_retention: true, link_discovery: true, pagination: true, export_formats: ['jsonl', 'json', 'csv'], resume: true, pause: true, http_redirect_policy_before_send: true, https_redirect_policy_before_send: true, auto: true, sessions: true, cloud_fallback: false } };
}
