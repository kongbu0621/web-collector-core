// Loaded only in the CLI test subprocess. Keep the command's argument parser,
// route callbacks, report writer and exit status. No transport or browser runs.
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';

export * from 'node:fs/promises';

const options = JSON.parse(process.env.PROBE_CASE);
const trace = { sent: [], closed: 0, aborted: 0 };
const inventory = options.inventory;
let changed;
function update(stage, trial = 1) {
  if (inventory?.stage === stage && (inventory.trial ?? 1) === trial) changed = inventory.backend;
}
process.on('exit', () => console.log(JSON.stringify(trace)));
registerHooks({ resolve(name, context, next) {
  if (context.parentURL?.endsWith('/scripts/diagnose-practice-proxy.mjs') &&
      ['impit', 'playwright', '../dist/backends/browser-files.js', '../dist/index.js',
        'node:fs/promises', 'node:timers/promises'].includes(name))
    return { shortCircuit: true, url: import.meta.url };
  return next(name, context);
} });

export async function mkdtemp(prefix, ...args) {
  const path = await fs.mkdtemp(prefix, ...args);
  if (basename(prefix) === '.practice-report-') update('preflight');
  return path;
}

export async function rm(path, ...args) {
  await fs.rm(path, ...args);
  if (basename(path).startsWith('practice-check-')) update('cleanup', trace.closed);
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
  if (options.fault === 'unfinished') return new Promise(() => {});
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
  // Let the timer's direct waiter run, then simulate a busy microtask.
  if (options.afterWake === trace.sent.length && !trace.paused) {
    trace.paused = true;
    queueMicrotask(() => queueMicrotask(() => { now += 1200; }));
  }
  return value;
}

function recordSend() {
  if (options.dispatch?.index === trace.sent.length) now += options.dispatch.cost;
  trace.sent.push(now);
}

function addMarkers(headers, markers) {
  if (markers === true) headers.set('cf-mitigated', 'challenge');
  else if (Array.isArray(markers)) {
    for (const value of markers) headers.append('cf-mitigated', value);
  }
}

export class Impit {
  async fetch(url, { signal } = {}) {
    recordSend();
    const robots = url.endsWith('/robots.txt');
    if (!robots) update('home');
    const timing = (robots ? options.robotsTiming : options.homeTiming) ?? {};
    if (timing.track) signal?.addEventListener('abort', () => { trace.cancelled = true; });
    if (timing.pending === 'headers') return new Promise(() => {});
    if (timing.fetchError) throw Object.assign(new Error('private-fixture-detail'), { name: timing.fetchError });
    now += timing.headers ?? 0;
    const read = async text => {
      if (timing.track) trace.read = true;
      if (timing.pending === 'body') return new Promise(() => {});
      if (timing.readError) throw Object.assign(new Error('private-fixture-detail'), { name: timing.readError });
      now += timing.body ?? 0;
      return text;
    };
    const headers = new Headers({ 'content-type': robots ? 'text/plain' : 'text/html' });
    addMarkers(headers, robots ? options.robotsChallenge : options.homeChallenge);
    if (robots && options.robotsMime) headers.set('content-type', options.robotsMime);
    let rules = 'User-agent: *\nAllow: /\nCrawl-delay: ' + (options.delay ?? 0);
    if (robots && options.largePolicy) {
      const { length, rule, unicode } = options.largePolicy;
      const tail = '\nUser-agent: *\n' + rule;
      rules = '#'.padEnd(length - tail.length, unicode ? '字' : 'x') + tail;
    }
    if (robots) return { status: 200, headers, text: () => read(options.policy ?? rules) };
    if (options.fault === 'race') writeFileSync(process.argv.at(-1), 'keep', { flag: 'wx' });
    if (options.homeMime) headers.set('content-type', options.homeMime);
    return { status: options.homeStatus ?? 200, headers, text: async () => {
      if (options.homeReadError) throw new Error('private-fixture-detail');
      return read(options.html ?? '<h1>Scraping</h1><a href="/javascript-rendering">Exercise</a>');
    } };
  }
}

export const versions = () => ({ node: process.version });
export const browserFiles = async (_, backend) => Object.defineProperty({ backend, version: 'fixture' }, 'recheck', {
  value() {
    if (changed === backend) throw new Error('private-fixture-detail');
  }
});
export function browserFileResolver(manifest) {
  if (inventory) trace.resolvers = (trace.resolvers ?? 0) + 1;
  return backend => browserFiles(manifest, backend);
}

let launches = 0;
async function launchPersistentContext(_, config) {
  const launch = options.launch;
  const trial = ++launches;
  if (inventory) trace.launches = trial;
  update('launch', trial);
  const selected = launch && trial === launch.target;
  if (selected) {
    trace.launchTimeout = config.timeout;
    now += launch.cost ?? 0;
    if (launch.wait === 'pending') return new Promise(() => {});
    if (launch.wait) await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    if (launch.wait === 'reject') throw new Error('private-fixture-detail');
  }
  const page = new EventEmitter();
  const frame = {};
  const first = !trace.closed;
  const started = now;
  const setup = first && options.setup;
  const during = first && options.during;
  const prepare = async stage => {
    if (!setup) return;
    (trace.steps ??= []).push(stage);
    now += setup[stage] ?? 0;
    if (setup.fail === stage) throw new Error('private-fixture-detail');
    if (setup.hold === stage) return new Promise(() => {});
  };
  let route, target, afterSnapshot, duringClose;
  const completions = [];
  const send = async (url, type) => {
    const request = { method: () => 'GET', url: () => url, redirectedFrom: () => null,
      resourceType: () => type, frame: () => frame };
    let allowed = false;
    await route({ request: () => request, abort: () => { trace.aborted++; },
      continue: () => { recordSend(); allowed = true; } });
    return allowed ? request : null;
  };
  const respond = (request, status, flagged, mime = 'text/html', body = options.body) => {
    const transfer = first && options.transfer?.[request.resourceType()];
    const headers = new Headers({ 'content-type': mime });
    addMarkers(headers, flagged);
    const response = { request: () => request, url: request.url, status: () => status,
      headers: () => Object.fromEntries(headers),
      body: async () => {
        if (transfer) (trace.reads ??= []).push(request.resourceType());
        if (first && options.phase === 'body') {
          queueMicrotask(() => signal('body'));
          return new Promise(() => {});
        }
        if (first && options.bodyAt !== undefined) now = started + options.bodyAt;
        if (body === 'failed') throw new Error('private-fixture-detail');
        if (body === 'pending') return new Promise(() => {});
        if (body === 'encoding') return Buffer.from([91, 34, 255, 34, 93]);
        return Buffer.from(body ?? '[{"name":"private-fixture-detail"}]');
      } };
    if (during?.singleRead && request.resourceType() === 'document') {
      const read = response.headers;
      response.headers = () => {
        trace.headerReads = (trace.headerReads ?? 0) + 1;
        if (trace.headerReads > 1) throw new Error('private-fixture-detail');
        return read();
      };
    }
    if (during?.event && request.resourceType() === 'document') {
      if (during.event === 'close') duringClose = () => page.emit('response', response);
    } else page.emit('response', response);
    const finish = () => {
      if (transfer?.at !== undefined) now = started + transfer.at;
      if (transfer?.pending) return;
      page.emit(transfer?.failed ? 'requestfailed' : 'requestfinished',
        transfer?.unrelated ? { ...request } : request);
    };
    if (transfer?.afterDom) completions.push(finish);
    else finish();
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
  page.goto = async (url, config) => {
    if (inventory) trace.navigations = (trace.navigations ?? 0) + 1;
    if (selected) trace.navigated = true;
    if (setup) {
      trace.navigationTimeout = config.timeout;
      if (setup.navigationTimeout) {
        now += config.timeout;
        throw Object.assign(new Error(), { name: 'TimeoutError' });
      }
    }
    target = url;
    if (during?.noResponse) return new Promise(() => {});
    const doc = await send(url, 'document');
    if (during) {
      const response = respond(during.unrelated ? { ...doc } : doc, during.status, during.marker);
      if (during.substatus) {
        const script = await send(new URL('/build/assets/app-test.js', url).href, 'script');
        respond(script, during.substatus, during.submarker);
      }
      if (during.more) trace.more = !!await send(new URL('/ajax/products/json', url).href, 'xhr');
      if (during.at !== undefined) now = started + during.at;
      if (during.end === 'close') return new Promise(resolve => {
        duringClose = () => resolve(response);
      });
      if (during.end === 'return') return response;
      if (during.end === 'once') throw { get message() {
        trace.diagnosticReads = (trace.diagnosticReads ?? 0) + 1;
        if (trace.diagnosticReads > 1) throw new Error('private-fixture-detail');
        return 'net::ERR_CERT_DATE_INVALID';
      } };
      if (during.end === 'timeout') throw Object.assign(new Error(), { name: 'TimeoutError' });
      if (during.end === 'error') throw new Error('private-fixture-detail');
      if (during.end === 'late') {
        await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
        trace.late = !!trace.closed;
        throw new Error('private-fixture-detail');
      }
      return new Promise(() => {});
    }
    if (options.repeatDocument && (first || url.endsWith('/antibot-challenge'))) await send(url, 'document');
    if (trace.closed === 2 && options.stalledText === 'heading') return respond(doc, 200, false);
    if (options.validHeadings && url.endsWith('/antibot-challenge')) return respond(doc, 200, false);
    if (url.endsWith('/antibot-challenge')) return respond(doc, 403, true);
    if (first && options.documentStatus) return respond(doc, options.documentStatus, options.documentMarkers);
    if (first && options.rejection) {
      const fail = () => { throw new Error('private-fixture-detail'); };
      let reads = 0;
      if (options.rejection === 'once')
        throw { get message() { return reads++ ? fail() : 'net::ERR_CERT_DATE_INVALID'; } };
      throw Object.defineProperty({}, options.rejection, { get: fail });
    }
    const nav = respond(doc, first ? options.navigation ?? 200 : 200, false);
    if (first && options.navigation) throw Object.assign(new Error(), { name: 'TimeoutError' });
    const product = new URL('/ajax/products/json?page=1', url).href;
    const [api, script] = await Promise.all([send(product, 'fetch'), send(new URL('/build/assets/app-test.js', url).href, 'script')]);
    pending.push(script);
    if (first && options.statuses?.length > 1) pending.push(await send(product + '2', 'xhr'));
    if (first && options.secondBody) {
      const other = await send(product + '2', 'xhr');
      afterSnapshot = () => respond(other, 200, false, 'application/json', options.secondBody);
    }
    const headers = () => respond(options.unrouted ? { ...api } : api, 200, options.apiChallenge,
      options.mime ?? 'application/json; charset=utf-8');
    if (first && options.phase === 'headers') afterSnapshot = () => signal('headers');
    else if (first && options.late) afterSnapshot = () => {
      if (options.headersAt !== undefined) now = started + options.headersAt;
      if (options.late === 'failed') page.emit('requestfailed', api);
      else headers();
    };
    else if (api) headers();
    if (first && options.transfer?.xhr) {
      const other = await send(product + '2', 'xhr');
      respond(other, 200, false, 'application/json', options.transfer.xhr.body ?? '[2]');
    }
    signal('load');
    if (first && options.phase === 'load') await send(product, 'xhr');
    if (first && options.queued) {
      for (let i = 0; i < options.queued; i++) void send(product + i, 'xhr');
    }
    if (first && options.otherNavigation) return { ...nav, request: () => ({ ...doc }) };
    if (first && options.otherUrl) return { ...nav, url: () => url + '/other' };
    if (setup && setup.navigationEnd !== undefined) now = started + setup.navigationEnd;
    if (setup?.extra === 'queue') trace.initial = !!await send(product, 'xhr');
    if (setup?.extra) trace.extra = !!await send(product, 'xhr');
    return nav;
  };
  const render = options.render?.trial === trial ? options.render : undefined;
  const candidates = (selector, rows) => selector.endsWith(':visible') ? rows.filter(row => row[0]) : rows;
  page.locator = selector => ({
    first: () => ({ waitFor: async config => {
      if (render && !candidates(selector, render.elements)[0]?.[0])
        throw Object.assign(new Error(), { name: 'TimeoutError' });
      if (first && options.pendingSelector) return new Promise(() => {});
      if (setup) trace.nameTimeout = config.timeout;
      if (setup?.after !== undefined) {
        now = started + setup.after;
        trace.after = !!await send(new URL('/ajax/products/json', target).href, 'xhr');
      }
      signal('wait');
      signal('dom');
      if (first && options.phase === 'wait') throw Object.assign(new Error(), { name: 'TimeoutError' });
    } }),
    allTextContents() { return this.readTexts(1); },
    allInnerTexts() { return this.readTexts(2); },
    async readTexts(index) {
      update('content', trial);
      if (first && options.phase === 'dom') trace.readAfterStop = true;
      if (first && options.phase === 'texts') {
        queueMicrotask(() => signal('texts'));
        return new Promise(() => {});
      }
      if ((first && options.stalledText === 'names') || (trace.closed === 2 && options.stalledText === 'heading'))
        return new Promise(() => {});
      if (afterSnapshot) setImmediate(() => { if (!trace.closed) afterSnapshot(); });
      if (completions.length) setImmediate(() => {
        if (!trace.closed) for (const finish of completions) finish();
      });
      if (render) return candidates(selector, render.snapshot ?? render.elements).map(row => row[index]);
      if (options.validHeadings && target.endsWith('/antibot-challenge'))
        return ['Synthetic fixture bypassed antibot challenge'];
      return ['item', '  '];
    }
  });
  return { browser: () => ({ version: () => 'fixture' }), pages: () => setup && !setup.existing ? [] : [page],
    async newPage() { await prepare('page'); return page; },
    routeWebSocket() { return prepare('socket'); },
    async route(_, handler) {
      if (inventory) trace.configured = (trace.configured ?? 0) + 1;
      update('setup', trial);
      route = handler;
      if (setup?.premature)
        trace.premature = !!await send('https://www.scrapingcourse.com/javascript-rendering', 'document');
      await prepare('http');
    },
    async close() {
      trace.closed++;
      duringClose?.();
      update('close', trial);
      if (selected) trace.launchClosed = (trace.launchClosed ?? 0) + 1;
      if (during?.lateLimit) respond({ url: () => target, resourceType: () => 'script' }, 429, false);
      signal('close');
      if (first && options.closePending) return new Promise(() => {});
      if (first && options.closeTime) now += options.closeTime;
      if (first && options.routeOnClose) await send(new URL('/ajax/products/json', target).href, 'xhr');
      if (first && options.closeError) throw Object.assign(new Error(), { name: 'TimeoutError' });
    } };
}
export const chromium = { launchPersistentContext }, firefox = chromium;
