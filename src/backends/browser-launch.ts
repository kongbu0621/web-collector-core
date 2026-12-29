import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { access, constants, lstat, mkdtemp, open, readdir, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Browser, LaunchOptions } from 'playwright';
import { parseUniqueJson } from '../adapters/plain-json.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import type { BrowserFiles } from './browser-files.js';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';

type GeneratedOptions = { options: LaunchOptions & { env: Record<string, string> }; config: Record<string, unknown> };
type CamoufoxProfile = { config?: unknown; prefs?: unknown };
const maxMessageBytes = 1_048_576;
const optionsWorker = fileURLToPath(new URL('./camoufox-options-worker.js', import.meta.url));

const fixedPrefs = {
  'extensions.allowPrivateBrowsingByDefault': true, 'browser.cache.disk.enable': false, 'browser.cache.memory.enable': false,
  'network.proxy.no_proxies_on': '', 'network.proxy.allow_hijacking_localhost': true,
  'network.dns.disablePrefetch': true, 'network.prefetch-next': false,
  'network.http.speculative-parallel-limit': 0, 'network.trr.mode': 5,
  'media.peerconnection.enabled': false, 'app.update.auto': false, 'app.update.enabled': false,
  'datareporting.healthreport.uploadEnabled': false, 'toolkit.telemetry.enabled': false,
  'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false,
};

function workerInput(files: BrowserFiles, headless: boolean, saved?: CamoufoxProfile) {
  return JSON.stringify({ executable: files.executable, headless, config: saved?.config, prefs: saved?.prefs });
}

// A spread of process.env loses Windows' case-insensitive lookup. Remove
// stale slices before merging either environment, including any extra tail.
function clearCamoufoxOverrides(env: NodeJS.ProcessEnv, worker = false): void {
  for (const key of Object.keys(env)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (name.startsWith('CAMOU_CONFIG_') ||
        (worker && (name === 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD' || name === 'CAMOUFOX_INSTALL_DIR')))
      delete env[key];
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validConfig(value: unknown): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length > 0;
}

function validPrefs(value: unknown): value is NonNullable<LaunchOptions['firefoxUserPrefs']> {
  return record(value) && Object.values(value).every(item =>
    typeof item === 'string' || typeof item === 'boolean' || Number.isFinite(item));
}

function restorablePrefs(value: unknown) {
  // A missing default can be added. Never silently overwrite a stored value.
  return validPrefs(value) && Object.keys(value).length > 0 &&
    Object.entries(fixedPrefs).every(([key, pref]) => !Object.hasOwn(value, key) || value[key] === pref);
}

export function camoufoxSession({ config, prefs, browser_state }: Record<string, unknown>, files: BrowserFiles, headless: boolean) {
  // A test CA can seed the config before the first launch. Once cookies or
  // localStorage exist, restoring them requires both parts of the fingerprint.
  if ((config !== undefined && !validConfig(config)) ||
      (prefs !== undefined && (config === undefined || !restorablePrefs(prefs))) ||
      (browser_state !== undefined && (config === undefined || prefs === undefined)) ||
      (config !== undefined && Buffer.byteLength(workerInput(files, headless, { config, prefs })) > maxMessageBytes))
    throw new CollectorError('STORAGE_ERROR', 'session', 'Incomplete or invalid private browser session.');
  return { config, prefs };
}

function launchFailure(error: unknown, signal: AbortSignal, message: string): CollectorError {
  const caught = error instanceof CollectorError ? error : new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', message);
  return decideOperationFailure(undefined, caught, signal.aborted ? abortError(signal) : undefined);
}

export function checkBrowserMode(files: BrowserFiles, headless: boolean, stage: 'browser_preflight' | 'browser_launch'): void {
  if (!headless && files.build === 'chromium-headless')
    throw new CollectorError('CAPABILITY_UNAVAILABLE', stage, 'Headed diagnosis requires the full Chromium build.');
}

async function engineFor(backend: BrowserFiles['backend']) {
  const { chromium, firefox } = await import('playwright');
  return backend === 'chromium' ? chromium : firefox;
}

export async function launcherAvailable(backend: BrowserFiles['backend']): Promise<boolean> {
  if (typeof (await engineFor(backend))?.launch !== 'function') return false;
  if (backend === 'camoufox') {
    // camoufox-js reads its installation directory at import time. Leave
    // execution to the isolated worker, but check both entry files here.
    for (const path of [optionsWorker, fileURLToPath(import.meta.resolve('camoufox-js'))]) {
      if (!(await stat(path)).isFile()) return false;
      await access(path, constants.R_OK);
    }
  }
  return true;
}

// Keep the directory open until cleanup. An unlinked inode can otherwise
// be reused immediately by an unrelated directory at the same path.
async function chromiumTemporary() {
  const path = await mkdtemp(join(resolve(tmpdir()), 'web-collector-chromium-'));
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory()) throw new Error('Browser temporary directory unavailable.');
  const pin = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => undefined);
  const check = (current: typeof info) => {
    if (!current.isDirectory() || current.dev !== info.dev || current.ino !== info.ino)
      throw new Error('Browser temporary directory changed.');
  };
  return { path, pin, check };
}

async function removeChromiumTemporary({ path, pin, check }: Awaited<ReturnType<typeof chromiumTemporary>>) {
  try {
    check(await lstat(path, { bigint: true }));
    if (pin) {
      check(await pin.stat({ bigint: true }));
      // Never recurse through the original name. Even between the identity
      // check and removal it can be replaced. Preserve non-UTF-8 filenames.
      const root = `/proc/self/fd/${pin.fd}/`;
      for (const name of await readdir(root, { encoding: 'buffer' }))
        await rm(Buffer.concat([Buffer.from(root), name]), { recursive: true });
      check(await lstat(path, { bigint: true }));
    }
    // A failed open never hands the path to Chromium. Only remove it empty.
    await rmdir(path);
  } finally { await pin?.close(); }
}

// Linux Chromium can leave shared memory files in TMPDIR after shutdown.
// Reserve the directory separately, before starting the browser acquisition.
// A close racing with either acquisition must be able to join both of them.
export async function acquireBrowser(scope: ResourceScope, phase: number, files: BrowserFiles, headless: boolean,
  signal: AbortSignal, proxy?: LaunchOptions['proxy'], saved?: CamoufoxProfile, guardAddon?: string) {
  checkAbort(signal);
  let scratch: string | undefined;
  let launchFiles = files;
  if (files.backend === 'chromium' && process.platform === 'linux') {
    const temporary = await scope.acquire('chromium-temporary', chromiumTemporary, removeChromiumTemporary, phase + 1);
    if (!temporary.pin)
      throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Browser temporary directory unavailable.');
    temporary.check(await temporary.pin.stat({ bigint: true }));
    // Check both sides of the asynchronous launch. Until the second check
    // passes, launchBrowser still owns and can close the new browser.
    launchFiles = {
      ...files,
      recheck(phase) {
        files.recheck?.(phase);
        const current = lstatSync(temporary.path, { bigint: true });
        temporary.check(current);
        if (current.mode & 0o077n) throw new Error('Browser temporary directory is no longer private.');
      },
    };
    // Full Chromium appends a singleton socket name. Linux sun_path has
    // 108 bytes including the terminator. Keep the caller's private TMPDIR
    // even when the browser needs a shorter name for that same directory.
    const socket = join(temporary.path, 'org.chromium.Chromium.XXXXXX', 'SingletonSocket');
    scratch = files.build === 'chromium-full' && Buffer.byteLength(socket) >= 108
      ? `/proc/${process.pid}/fd/${temporary.pin.fd}` : temporary.path;
    checkAbort(signal);
  }
  return scope.acquire('browser', () => launchBrowser(launchFiles, headless, signal, proxy, saved, guardAddon, scratch),
    launched => launched.browser.close(), phase);
}

export async function launchBrowser(files: BrowserFiles, headless: boolean, signal: AbortSignal,
  proxy?: LaunchOptions['proxy'], saved?: CamoufoxProfile, guardAddon?: string, scratch?: string): Promise<{ browser: Browser; config?: unknown; prefs?: unknown }> {
  checkAbort(signal);
  checkBrowserMode(files, headless, 'browser_launch');
  let config: unknown, prefs: unknown;
  let options: LaunchOptions = { executablePath: files.executable, headless, timeout: 20000,
    args: ['--proxy-bypass-list=<-loopback>', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] };
  if (scratch) options.env = { ...process.env, TMPDIR: scratch } as Record<string, string>;
  if (files.backend === 'camoufox') {
    const generated = await camoufoxOptions(files, headless, signal, saved, guardAddon);
    config = generated.config;
    options = generated.options;
    const inherited = { ...process.env };
    clearCamoufoxOverrides(inherited);
    options.env = { ...inherited, ...options.env } as Record<string, string>;
    prefs = options.firefoxUserPrefs;
  }
  const owner = new ResourceScope();
  let primary: CollectorError | undefined;
  try {
    const engine = await engineFor(files.backend);
    checkAbort(signal);
    files.recheck?.();
    checkAbort(signal);
    const browser = await engine.launch({ ...options, proxy, timeout: 20000 });
    const resource = owner.defer('browser', () => browser.close());
    checkAbort(signal);
    if (browser.version() !== files.version) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Running browser version does not match the pinned build.');
    files.recheck?.('after-launch');
    checkAbort(signal);
    resource.disown(); // The caller reserved ownership of this pending launch.
    return { browser, config, prefs };
  } catch (error) {
    primary = launchFailure(error, signal, 'Pinned browser could not launch; check operating-system libraries and process restrictions.');
    throw primary;
  } finally {
    const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
  }
}

function configureEnvironment({ options, config }: GeneratedOptions, guardAddon?: string): void {
  // Keep the temporary addon out of the persisted session. The OS encodes
  // each value independently, so never split a UTF-16 surrogate pair.
  const text = JSON.stringify(guardAddon ? { ...config, addons: [guardAddon] } : config);
  clearCamoufoxOverrides(options.env);
  for (let start = 0, index = 1; start < text.length; index++) {
    let end = Math.min(start + 2047, text.length);
    if (text.codePointAt(end - 1)! > 0xffff) end--;
    options.env['CAMOU_CONFIG_' + index] = text.slice(start, end);
    start = end;
  }
}

export async function camoufoxOptions(files: BrowserFiles, headless: boolean, signal: AbortSignal,
  saved?: CamoufoxProfile, guardAddon?: string): Promise<GeneratedOptions> {
  const owner = new ResourceScope();
  let primary: CollectorError | undefined;
  try {
    const input = workerInput(files, headless, saved);
    if (Buffer.byteLength(input) > maxMessageBytes) throw new Error();
    // camoufox-js logs the download skip to stdout, which carries a single JSON reply.
    const env = { ...process.env };
    clearCamoufoxOverrides(env, true);
    env.CAMOUFOX_INSTALL_DIR = files.directory;
    checkAbort(signal);
    const timeout = 15000, started = performance.now();
    const child = spawn(process.execPath, [optionsWorker], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0, failed = false, closed = false, spawnFailed = false;
    const completed = new Promise<number | null>(resolve => child.once('close', code => { closed = true; resolve(code); }));
    // An inherited stdout or stderr can outlive the worker. On interruption
    // close our ends of the pipes, then join the worker's actual close event.
    const pipes = [child.stdin, child.stdout, child.stderr];
    const pipeResources = pipes.map(pipe => owner.defer('process-pipe', () => {
      if (!closed) pipe.destroy();
    }, 5));
    const childResource = owner.defer('process', async () => {
      try {
        if (!closed && !spawnFailed && child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      }
      finally { await completed; }
    }, 10);
    // A deadline or overflow invalidates the reply even if exit wins the kill race.
    const stop = () => {
      if (failed) return;
      failed = true;
      for (const resource of pipeResources) void resource.release();
      void childResource.release();
    };
    const processError = () => {
      // A failed spawn has no process to signal but still emits close.
      spawnFailed = child.pid === undefined;
      stop();
    };
    for (const stream of [child, ...pipes]) {
      const onError = stream === child ? processError : stop;
      owner.defer('error-listener', () => { stream.off('error', onError); }, 20);
      stream.on('error', onError);
    }
    const data = (chunk: Buffer) => {
      if (failed) return;
      if (chunk.length > maxMessageBytes - size) return stop();
      chunks.push(chunk);
      size += chunk.length;
    };
    owner.defer('data-listener', () => { child.stdout.off('data', data); }, 20);
    child.stdout.on('data', data);
    child.stderr.resume();
    const remaining = timeout - (performance.now() - started);
    if (failed || remaining <= 0) throw new Error();
    const timer = setTimeout(stop, Math.ceil(remaining));
    owner.defer('timer', () => clearTimeout(timer), 0);
    owner.defer('abort-listener', () => signal.removeEventListener('abort', stop), 0);
    signal.addEventListener('abort', stop, { once: true });
    checkAbort(signal);
    child.stdin.end(input);
    const code = await completed; checkAbort(signal);
    // The close event and its microtasks can run before an overdue timer.
    if (failed || code !== 0 || !size || performance.now() - started >= timeout) throw new Error();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    const result = parseUniqueJson(text) as GeneratedOptions;
    if (!validConfig(result?.config) || !record(result.options) || !record(result.options.env)
      || Object.values(result.options.env).some(value => typeof value !== 'string')
      || (result.options.firefoxUserPrefs !== undefined && !validPrefs(result.options.firefoxUserPrefs))
      || result.options.executablePath !== files.executable || result.options.headless !== headless) throw new Error();
    // Compare with the request bytes. The caller may have mutated its objects
    // while the worker ran, and JSON object member order is immaterial.
    const sent = JSON.parse(input);
    if ((sent.config !== undefined && !isDeepStrictEqual(result.config, sent.config)) ||
        (sent.prefs !== undefined && (!restorablePrefs(sent.prefs) ||
          !isDeepStrictEqual(result.options.firefoxUserPrefs, sent.prefs)))) throw new Error();
    result.options.firefoxUserPrefs = { ...result.options.firefoxUserPrefs, ...fixedPrefs };
    // BrowserResources supplies a profile even for the first page. A later
    // worker must be able to echo the effective preferences in the same
    // reply envelope, before temporary addon paths and environment are added.
    if (saved !== undefined && Buffer.byteLength(JSON.stringify(result)) > maxMessageBytes) throw new Error();
    configureEnvironment(result, guardAddon);
    // Decoding and checking a near-limit reply can itself cross the deadline.
    checkAbort(signal);
    if (failed || performance.now() - started >= timeout) throw new Error();
    return result;
  } catch (error) {
    primary = launchFailure(error, signal, 'Camoufox configuration or native dependencies are unavailable.');
    throw primary;
  } finally {
    const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
  }
}
