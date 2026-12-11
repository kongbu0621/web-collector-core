import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { browserFiles } from '../backends/browser-files.js';
import { launchBrowser } from '../backends/browser-launch.js';
import { BrowserRequestGate } from '../backends/request-gate.js';
import { GuardProxy } from '../backends/guard-proxy.js';
import { validateConfig } from '../config/index.js';
import { probeDataDirectory } from '../storage/run-store.js';
import { finalize } from './finalize.js';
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
  let impit = false;
  try { const { Impit } = await import('impit'); new Impit({ ignoreTlsErrors: false }); impit = true; } catch { /* Report unavailable without downloading. */ }
  let storage = false;
  try { await import('@crawlee/fs-storage'); storage = true; } catch { /* Native backend unavailable. */ }
  const node = Number(process.versions.node.split('.')[0]) === 24;
  let writable: boolean | null = null;
  if (options.data_dir) { try { await probeDataDirectory(options.data_dir); writable = true; } catch { writable = false; } }
  const browsers: Record<string, { available: boolean; launch_verified: boolean; request_guard_verified: boolean; version: string | null; reason: string | null }> = {};
  for (const backend of ['chromium', 'camoufox'] as const) {
    let requestGuardVerified=false;
    const probe='http://collector-doctor.invalid/guard-probe';
    const gate=new BrowserRequestGate(backend,async request=>{if(request.url===probe)requestGuardVerified=true;throw new Error('Doctor has no active external source');},()=>{});
    const guard = new GuardProxy(validateConfig({ schema_version: '4', source_id: 'doctor', allowed_hosts: ['localhost'], extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] } }),undefined,gate);
    try {
      const files = await browserFiles(options.browser_manifest, backend);
      await gate.prepare();await guard.start(); const u = new URL(guard.url);
      const { browser } = await launchBrowser(files, true, AbortSignal.timeout(30000), { server: u.origin, username: u.username, password: u.password },undefined,gate.addonDirectory);
      try{
        await gate.attach(browser);const context=await browser.newContext();const page=await context.newPage();
        await gate.bind(page,AbortSignal.timeout(15000));await page.goto(probe,{timeout:5000}).catch(()=>{});await gate.idle();
        if(!requestGuardVerified)throw new Error('Native request guard did not intercept the local doctor probe');
      }finally{await finalize([()=>gate.unbind(),()=>browser.close()]);}
      browsers[backend] = { available: node && storage, launch_verified: true, request_guard_verified:true, version: files.version, reason: node && storage ? null : 'Node 24 or storage dependency is unavailable.' };
    } catch { browsers[backend] = { available: false, launch_verified: false, request_guard_verified:false, version: null, reason: 'Pinned files, native libraries, or browser launch unavailable; no download attempted.' }; }
    finally {
      try { await finalize([()=>gate.close(),()=>guard.close()]); }
      catch { browsers[backend] = { available: false, launch_verified: false, request_guard_verified:false, version: null, reason: 'Local browser diagnostic cleanup failed; no download attempted.' }; }
    }
  }
  return { schema_version: '4', milestone: 'S4.3.6 development', platform: process.platform, architecture: process.arch,
    node_supported: node, versions: versions(), storage_available: storage, data_directory: { checked: writable !== null, writable },
    backends: {
      impit: { available: impit && storage && node, reason: impit && storage && node ? null : 'Node 24 or required native dependencies are unavailable.' },
      chromium: browsers.chromium!,
      camoufox: browsers.camoufox!,
    }, features: { camoufox_page_binding_ack: true, source_adapter_plugins: true, adapter_api_version: '1', adapter_worker_is_security_sandbox: false, feed_formats: ['rss2', 'atom1'], cleanup_preview: true, cleanup_execution: process.platform === 'linux', source_retention: true, link_discovery: true, pagination: true, export_formats: ['jsonl', 'json', 'csv'], resume: true, pause: true, http_redirect_policy_before_send: true, https_redirect_policy_before_send: true, auto: true, sessions: true, cloud_fallback: false } };
}
