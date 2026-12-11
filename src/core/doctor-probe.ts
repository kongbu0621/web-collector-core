import type { BrowserFiles } from '../backends/browser-files.js';
import { launchBrowser } from '../backends/browser-launch.js';
import { BrowserRequestGate } from '../backends/request-gate.js';
import { GuardProxy } from '../backends/guard-proxy.js';
import { validateConfig } from '../config/index.js';
import { ResourceScope } from './resource-scope.js';

/** One diagnostic backend. Each probe owns its resources; failure never prevents
 * the next backend's diagnosis. All navigation remains denied by the gate. */
export async function probeBrowser(files: BrowserFiles): Promise<{ verified: boolean; cleanup_failed: boolean }> {
  const owner = new ResourceScope(); let verified = false, report;
  const deadline = (ms: number) => {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), ms);
    owner.defer('deadline', () => clearTimeout(timer), 0); return control.signal;
  };
  try {
    let intercepted = false;
    const probe = 'http://collector-doctor.invalid/guard-probe';
    const gate = owner.own('gate', new BrowserRequestGate(files.backend, async request => {
      if (request.url === probe) intercepted = true;
      throw new Error('Doctor has no active external source');
    }, () => {}), gate => gate.close(), 30);
    const guard = owner.own('proxy', new GuardProxy(validateConfig({ schema_version: '4', source_id: 'doctor', allowed_hosts: ['localhost'],
      extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] } }), undefined, gate), guard => guard.close(), 40);
    await gate.prepare(); await guard.start(); const u = new URL(guard.url);
    const { browser } = await owner.acquire('browser', () => launchBrowser(files, true, deadline(30000),
      { server: u.origin, username: u.username, password: u.password }, undefined, gate.addonDirectory), launched => launched.browser.close(), 10);
    await gate.attach(browser);
    const context = await owner.acquire('context', () => browser.newContext(), context => context.close(), 20);
    const page = await owner.acquire('page', () => context.newPage(), page => page.close(), 15);
    await gate.bind(page, deadline(15000)); await page.goto(probe, { timeout: 5000 }).catch(() => {}); await gate.idle();
    verified = intercepted;
  } catch { /* Diagnostic output is a sanitized availability result. */ }
  finally { report = await owner.close(); }
  return { verified: verified && report.length === 0, cleanup_failed: report.length > 0 };
}
