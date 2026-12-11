import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, type Browser, type LaunchOptions } from 'playwright';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import type { BrowserFiles } from './browser-files.js';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';

export async function launchBrowser(files: BrowserFiles, headless: boolean, signal: AbortSignal,
  proxy?: LaunchOptions['proxy'], saved?: { config?: unknown; prefs?: unknown }, guardAddon?: string): Promise<{ browser: Browser; config?: unknown; prefs?: unknown }> {
  checkAbort(signal);
  if (!headless && files.build === 'chromium-headless') throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Headed diagnosis requires the full Chromium build.');
  let config: unknown, prefs: unknown;
  let options: LaunchOptions = { executablePath: files.executable, headless, timeout: 20000,
    args: ['--proxy-bypass-list=<-loopback>', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] };
  if (files.backend === 'camoufox') {
    const env = { ...process.env, CAMOUFOX_INSTALL_DIR: files.directory };
    for (const key of Object.keys(env)) if (/^CAMOU_CONFIG_|^PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD$/.test(key)) delete env[key as keyof typeof env];
    const output = await camoufoxOptions(files, headless, signal, env, saved);
    const generated = JSON.parse(output); config = generated.config;
    if (guardAddon) {
      const runtimeConfig = {...generated.config, addons:[guardAddon]};
      for (const key of Object.keys(generated.options.env ?? {})) if (/^CAMOU_CONFIG_\d+$/.test(key)) delete generated.options.env[key];
      const text=JSON.stringify(runtimeConfig);
      for(let offset=0;offset<text.length;offset+=2047)generated.options.env[`CAMOU_CONFIG_${Math.floor(offset/2047)+1}`]=text.slice(offset,offset+2047);
    }
    options = generated.options;
    const inherited = { ...process.env };
    for (const key of Object.keys(inherited)) if (/^CAMOU_CONFIG_/.test(key)) delete inherited[key];
    options.env = { ...inherited, ...options.env } as Record<string, string>;
    options.firefoxUserPrefs = { ...options.firefoxUserPrefs,
      'extensions.allowPrivateBrowsingByDefault': true, 'browser.cache.disk.enable': false, 'browser.cache.memory.enable': false, 'network.proxy.no_proxies_on': '', 'network.proxy.allow_hijacking_localhost': true,
      'network.dns.disablePrefetch': true, 'network.prefetch-next': false,
      'network.http.speculative-parallel-limit': 0, 'network.trr.mode': 5,
      'media.peerconnection.enabled': false, 'app.update.auto': false, 'app.update.enabled': false,
      'datareporting.healthreport.uploadEnabled': false, 'toolkit.telemetry.enabled': false,
      'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false };
    prefs = options.firefoxUserPrefs;
  }
  const owner = new ResourceScope();
  let primary: CollectorError | undefined;
  try {
    checkAbort(signal);
    const browser = await (files.backend === 'chromium' ? chromium : firefox).launch({ ...options, proxy, timeout: 20000 });
    const resource = owner.defer('browser', () => browser.close());
    checkAbort(signal);
    if (browser.version() !== files.version) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Running browser version does not match the pinned build.');
    resource.disown(); // The caller reserved ownership of this pending launch.
    return { browser, config, prefs };
  } catch (error) {
    primary = signal.aborted ? abortError(signal) : error instanceof CollectorError ? error
      : new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Pinned browser could not launch; check operating-system libraries and process restrictions.');
    throw primary;
  } finally {
    const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
  }
}

async function camoufoxOptions(files: BrowserFiles, headless: boolean, signal: AbortSignal,
  env: NodeJS.ProcessEnv, saved?: { config?: unknown; prefs?: unknown }): Promise<string> {
  const owner = new ResourceScope();
  let primary: unknown;
  try {
    checkAbort(signal);
    const child = spawn(process.execPath, [fileURLToPath(new URL('./camoufox-options-worker.js', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let result = '', overflow = false, failed = false, closed = false;
    const completed = new Promise<number | null>(resolve => child.once('close', code => { closed = true; resolve(code); }));
    const childResource = owner.defer('process', async () => { if (!closed) child.kill('SIGKILL'); await completed; }, 10);
    const stop = () => { void childResource.release(); };
    const timer = setTimeout(stop, 15000);
    owner.defer('timer', () => clearTimeout(timer), 0);
    signal.addEventListener('abort', stop, { once: true });
    owner.defer('abort-listener', () => signal.removeEventListener('abort', stop), 0);
    const error = () => { failed = true; };
    child.on('error', error); child.stdout.on('error', error); child.stderr.on('error', error);
    const data = (chunk: Buffer) => { result += chunk; if (result.length > 1048576) { overflow = true; stop(); } };
    const stdinError = () => {};
    child.stdout.on('data', data); child.stderr.resume(); child.stdin.on('error', stdinError);
    owner.defer('listeners', () => {
      child.off('error', error); child.stdout.off('error', error); child.stderr.off('error', error);
      child.stdout.off('data', data); child.stdin.off('error', stdinError);
    }, 20);
    child.stdin.end(JSON.stringify({ executable: files.executable, headless, ...saved }));
    if (signal.aborted) stop();
    const code = await completed; checkAbort(signal);
    if (failed || code || overflow || !result) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Camoufox configuration or native dependencies are unavailable.');
    return result;
  } catch (error) {
    primary = signal.aborted ? abortError(signal) : error instanceof CollectorError ? error
      : new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Cannot start the local Camoufox configuration process.');
    throw primary;
  } finally {
    const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
  }
}
