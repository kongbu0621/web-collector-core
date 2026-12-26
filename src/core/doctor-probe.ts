import { debuglog } from 'node:util';
import type { BrowserFiles } from '../backends/browser-files.js';
import { launchBrowser } from '../backends/browser-launch.js';
import { BrowserRequestGate } from '../backends/request-gate.js';
import { GuardProxy } from '../backends/guard-proxy.js';
import { validateConfig } from '../config/index.js';
import { CollectorError } from '../contracts/errors.js';
import { ResourceScope } from './resource-scope.js';

// Opt-in diagnostics for native probes. Never log paths, request data,
// launch arguments, private proxy credentials or raw exception messages.
const debug = debuglog('collector-doctor');

/** One diagnostic backend. Each probe owns its resources; failure never prevents
 * the next backend's diagnosis. All navigation remains denied by the gate. */
export async function probeBrowser(files: BrowserFiles): Promise<{ verified: boolean; cleanup_failed: boolean }> {
  const owner = new ResourceScope(); let verified = false, cleanupFailed = false;
  let phase = 'prepare';
  const startedAt = performance.now();
  const timed = async <T>(ms: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const control = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => control.abort(), ms);
    const deadline = owner.defer('deadline', () => clearTimeout(timer), 0);
    // The binding retains its signal during navigation. Its setup timer
    // must not cancel the next phase after a successful handoff.
    try {
      const value = await operation(control.signal);
      // A completion microtask can run ahead of an overdue timer.
      if (performance.now() - started >= ms) control.abort();
      control.signal.throwIfAborted();
      return value;
    }
    finally { await deadline.release(); }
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
    phase = 'launch';
    // Take ownership before the deadline check can reject a late result.
    const { browser } = await timed(30000, signal => owner.acquire('browser', () => launchBrowser(files, true, signal,
      { server: u.origin, username: u.username, password: u.password }, undefined, gate.addonDirectory), launched => launched.browser.close(), 10));
    phase = 'attach';
    await gate.attach(browser);
    phase = 'context';
    const context = await owner.acquire('context', () => browser.newContext(), context => context.close(), 20);
    const page = await owner.acquire('page', () => context.newPage(), page => page.close(), 15);
    phase = 'bind';
    await timed(15000, signal => gate.bind(page, signal));
    // Seeing the URL alone does not prove that navigation was refused.
    // Freeze both observations before draining any remaining callbacks.
    phase = 'navigation';
    intercepted = false;
    const timeout = 5000, started = performance.now();
    const rejected = await page.goto(probe, { timeout }).then(
      () => false,
      error => error instanceof Error && error.name !== 'TimeoutError',
    );
    const elapsed = performance.now() - started;
    const observed = intercepted && rejected && elapsed < timeout;
    debug('%s intercepted=%s rejected=%s navigation_ms=%d', files.backend, intercepted, rejected, Math.ceil(elapsed));
    phase = 'idle';
    await gate.idle();
    verified = observed;
  } catch (error) {
    debug('%s failed in %s (%s)', files.backend, phase, error instanceof CollectorError ? error.stage : 'native');
    // A failed launch can already have rolled back its own browser or
    // helper process before the probe acquired it. Retain that cleanup fact.
    cleanupFailed = error instanceof CollectorError && error.cause instanceof AggregateError;
  } finally {
    const report = await owner.close();
    cleanupFailed ||= report.length > 0;
    debug('%s verified=%s cleanup_failed=%s probe_ms=%d', files.backend, verified, cleanupFailed, Math.ceil(performance.now() - startedAt));
  }
  return { verified: verified && !cleanupFailed, cleanup_failed: cleanupFailed };
}
