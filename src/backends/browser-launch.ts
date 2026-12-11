import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, type Browser, type LaunchOptions } from 'playwright';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import type { BrowserFiles } from './browser-files.js';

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
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./camoufox-options-worker.js', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let result = '', overflow = false;
      const stop = () => child.kill('SIGKILL');
      const timer = setTimeout(stop, 15000); signal.addEventListener('abort', stop, { once: true });
      child.stdout.on('data', chunk => { result += chunk; if (result.length > 1048576) { overflow = true; stop(); } });
      child.stderr.resume(); child.stdin.on('error', () => {});
      child.once('error', () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Cannot start the local Camoufox configuration process.')); });
      child.once('close', code => {
        clearTimeout(timer); signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(abortError(signal));
        else if (code || overflow || !result) reject(new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Camoufox configuration or native dependencies are unavailable.'));
        else resolve(result);
      });
      child.stdin.end(JSON.stringify({ executable: files.executable, headless, ...saved }));
      if (signal.aborted) stop();
    });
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
  try {
    checkAbort(signal);
    const browser = await (files.backend === 'chromium' ? chromium : firefox).launch({ ...options, proxy, timeout: 20000 });
    if (signal.aborted) { await browser.close(); throw abortError(signal); }
    if (browser.version() !== files.version) { await browser.close(); throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Running browser version does not match the pinned build.'); }
    return { browser, config, prefs };
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    if (error instanceof CollectorError) throw error;
    throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Pinned browser could not launch; check operating-system libraries and process restrictions.');
  }
}
