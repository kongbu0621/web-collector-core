// Loaded only in the CLI test subprocess. Keep the command's argument parser,
// route callbacks, report writer and exit status. No transport or browser runs.
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';

export * from 'node:fs/promises';

const options = JSON.parse(process.env.PROBE_CASE);
const trace = { sent: [], closed: 0, aborted: 0 };
process.on('exit', () => console.log(JSON.stringify(trace)));
registerHooks({ resolve(name, context, next) {
  if (context.parentURL?.endsWith('/scripts/diagnose-practice-proxy.mjs') &&
      ['impit', 'playwright', '../dist/backends/browser-files.js', '../dist/index.js',
        'node:fs/promises', 'node:timers/promises'].includes(name))
    return { shortCircuit: true, url: import.meta.url };
  return next(name, context);
} });

export async function rm(path, ...args) {
  await fs.rm(path, ...args);
  if (options.removeError && basename(path).startsWith('practice-check-'))
    throw new Error('private-fixture-detail');
}

export async function writeFile(path, data, flags) {
  if (options.fault === 'partial' || options.fault === 'short') {
    await fs.writeFile(path, data.slice(0, 10), flags);
    if (options.fault === 'partial') throw new Error('private-fixture-detail');
    return;
  }
  return fs.writeFile(path, data, flags);
}

export async function link(...args) {
  if (options.fault === 'publish') throw new Error('private-fixture-detail');
  return fs.link(...args);
}

let now = 0, jump = 0;
Date.now = () => 1_800_000_000_000 + now + jump;
performance.now = () => now;
export async function setTimeout(ms, value, { signal } = {}) {
  const wake = now + ms;
  await new Promise(resolve => setImmediate(resolve));
  if (signal?.aborted) return value;
  if (trace.sent.length >= 3) jump = options.jump ?? 0;
  now = Math.max(now, wake, trace.sent.length >= 3 ? options.stall ?? 0 : 0);
  return value;
}

export class Impit {
  async fetch(url) {
    trace.sent.push(now);
    const robots = url.endsWith('/robots.txt');
    const headers = new Headers({ 'content-type': robots ? 'text/plain' : 'text/html' });
    if (robots && options.robotsChallenge) headers.set('cf-mitigated', 'challenge');
    if (robots && options.robotsMime) headers.set('content-type', options.robotsMime);
    const rules = 'User-agent: *\nAllow: /\nCrawl-delay: ' + (options.delay ?? 0);
    if (robots) return { status: 200, headers, text: async () => rules };
    if (options.fault === 'race') await fs.writeFile(process.argv.at(-1), 'keep', { flag: 'wx' });
    if (options.homeChallenge) headers.set('cf-mitigated', 'challenge');
    if (options.homeMime) headers.set('content-type', options.homeMime);
    return { status: options.homeStatus ?? 200, headers, text: async () => {
      if (options.homeReadError) throw new Error('private-fixture-detail');
      return options.html ?? '<h1>Scraping</h1><a href="/javascript-rendering">Exercise</a>';
    } };
  }
}

export const versions = () => ({ node: process.version });
export const browserFiles = async (_, backend) => ({ backend, version: 'fixture' });

async function launchPersistentContext() {
  const page = new EventEmitter();
  const frame = {};
  const first = !trace.closed;
  let route, target;
  const send = async (url, type) => {
    const request = { method: () => 'GET', url: () => url, redirectedFrom: () => null,
      resourceType: () => type, frame: () => frame };
    let allowed = false;
    await route({ request: () => request, abort: () => { trace.aborted++; },
      continue: () => { trace.sent.push(now); allowed = true; } });
    return allowed ? request : null;
  };
  const respond = (request, status, flagged, mime = 'text/html') => {
    const response = { request: () => request, url: request.url, status: () => status,
      headers: () => ({ 'content-type': mime, 'cf-mitigated': flagged ? 'challenge' : undefined }),
      body: async () => {
        if (options.body === 'failed') throw new Error('private-fixture-detail');
        if (options.body === 'pending') return new Promise(() => {});
        if (options.body === 'encoding') return Buffer.from([91, 34, 255, 34, 93]);
        return Buffer.from(options.body ?? '[{"name":"private-fixture-detail"}]');
      } };
    page.emit('response', response);
    return response;
  };
  const pending = [];
  const signal = phase => {
    if (first && options.phase === phase) {
      for (const status of options.statuses) respond(pending.shift(), status, options.flagged);
    }
  };
  page.mainFrame = () => frame;
  page.url = () => target;
  page.goto = async url => {
    target = url;
    const doc = await send(url, 'document');
    if (url.endsWith('/antibot-challenge')) return respond(doc, 403, true);
    const nav = respond(doc, first ? options.navigation ?? 200 : 200, false);
    if (first && options.navigation) throw Object.assign(new Error(), { name: 'TimeoutError' });
    const product = new URL('/ajax/products/json?page=1', url).href;
    const [api, script] = await Promise.all([send(product, 'fetch'), send(new URL('/build/assets/app-test.js', url).href, 'script')]);
    pending.push(script);
    if (first && options.statuses?.length > 1) pending.push(await send(product + '2', 'xhr'));
    if (api) respond(options.unrouted ? { ...api } : api, 200, options.apiChallenge,
      options.mime ?? 'application/json; charset=utf-8');
    signal('load');
    if (first && options.phase === 'load') await send(product, 'xhr');
    return nav;
  };
  page.locator = () => ({
    first: () => ({ waitFor: async () => {
      signal('wait');
      if (first && options.phase === 'wait') throw Object.assign(new Error(), { name: 'TimeoutError' });
    } }),
    allTextContents: async () => ['item', '  ']
  });
  return { browser: () => ({ version: () => 'fixture' }), pages: () => [page],
    routeWebSocket() {}, route(_, handler) { route = handler; },
    async close() {
      trace.closed++;
      signal('close');
      if (first && options.routeOnClose) await send(new URL('/ajax/products/json', target).href, 'xhr');
      if (first && options.closeError) throw Object.assign(new Error(), { name: 'TimeoutError' });
    } };
}
export const chromium = { launchPersistentContext }, firefox = chromium;
