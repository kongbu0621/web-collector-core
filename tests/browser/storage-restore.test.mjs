import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig } from '../../dist/index.js';
import { BrowserRequestGate } from '../../dist/backends/request-gate.js';
import { GuardProxy } from '../../dist/backends/guard-proxy.js';
import { browserFiles } from '../../dist/backends/browser-files.js';
import { launchBrowser } from '../../dist/backends/browser-launch.js';
import { fixture, source } from '../fixture.mjs';

test('Camoufox restores two isolated origins after guard startup without upstream requests', { timeout: 90000 }, async t => {
  await using cleanup = new AsyncDisposableStack();
  const sites = [];
  for (let i = 0; i < 2; i++) {
    const site = await fixture();
    cleanup.defer(() => site.close());
    sites.push(site);
  }
  const origins = sites.map((site, i) => ({ origin: site.base, localStorage: [{ name: 'fixture', value: 'value-' + i }] }));
  const controller = new AbortController();
  const failures = [];
  const gate = new BrowserRequestGate('camoufox', async request => {
    const url = new URL(request.url);
    assert.ok(sites.some(s => s.base === url.origin));
    assert.equal(request.method, 'GET');
    assert.ok(['/verify', '/favicon.ico'].includes(url.pathname));
  }, error => failures.push(error));
  cleanup.defer(() => gate.close());
  const proxy = new GuardProxy(validateConfig(source({ mode: 'stealth' })), async () => {
    failures.push('unexpected upstream');
    throw new Error('No upstream in this test');
  }, gate);
  cleanup.defer(() => proxy.close());
  await gate.prepare();
  await proxy.start();
  const u = new URL(proxy.url);
  const files = await browserFiles(process.env.COLLECTOR_TEST_BROWSER_MANIFEST, 'camoufox');
  const { browser } = await launchBrowser(files, true, t.signal,
    { server: u.origin, username: u.username, password: u.password }, undefined, gate.addonDirectory);
  cleanup.defer(() => browser.close());
  await gate.attach(browser, { origins: sites.map(s => s.base), signal: controller.signal });
  // Opening a blank page starts the addon. Force the order that used to
  // abort Playwright's internal navigation on a warm Windows launch.
  const blank = await browser.newContext();
  cleanup.defer(() => blank.close());
  await blank.newPage();
  await Promise.race([gate.ready, sleep(15000, null, { ref: false }).then(() => assert.fail('Missing guard'))]);
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: null,
    storageState: { cookies: [], origins } });
  cleanup.defer(() => context.close());
  controller.abort();
  assert.equal(gate.localOnly, true);
  const page = await context.newPage();
  cleanup.defer(() => page.close());
  await gate.bind(page, t.signal);
  cleanup.defer(() => gate.unbind());
  assert.equal(gate.localOnly, false);
  for (const [i, site] of sites.entries()) {
    const url = site.base + '/verify';
    await page.route(url, route => route.fulfill({ body: '<html></html>', contentType: 'text/html' }));
    await page.route(site.base + '/favicon.ico', route => route.fulfill({ status: 204 }));
    await page.goto(url);
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture')), 'value-' + i);
  }
  await gate.idle();
  assert.deepEqual(failures, []);
  assert.deepEqual(sites.map(s => s.hits.length), [0, 0]);
});
