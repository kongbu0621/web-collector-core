// Opt-in, read-only connectivity control for the same practice site as
// verify-real-sources.mjs. This never invokes collect or awards A07.
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getCACertificates } from 'node:tls';
import { parseArgs } from 'node:util';
import { load } from 'cheerio';
import { Impit } from 'impit';
import { chromium, firefox } from 'playwright';
import robotsParser from 'robots-parser';
import { browserFileResolver } from '../dist/backends/browser-files.js';
import { browserDiagnostic } from '../dist/backends/browser-errors.js';
import { isChallenge } from '../dist/backends/impit.js';
import { versions } from '../dist/index.js';

const origin = 'https://www.scrapingcourse.com';
const dynamic = origin + '/javascript-rendering';
const challenge = origin + '/antibot-challenge';
const robotsUrl = origin + '/robots.txt';
const agent = 'web-collector-core';
const timeout = 20000;
// robots-parser 3.1.2 examines only this many UTF-16 code units.
const maxPolicyLength = 2_097_152;

export function endpoint(value) {
  // Keep credentials, URL tricks, remote proxies and arbitrary paths out.
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value)
      || Number(value.split(':')[2].replace('/', '')) > 65535) throw new Error('INVALID_PROXY');
  return value;
}

export function permitted(target, request, rules) {
  if (request.method() !== 'GET' || request.redirectedFrom()) return false;
  const url = new URL(request.url());
  if (url.origin !== origin || url.username || url.password || !rules(url.href)) return false;
  const type = request.resourceType();
  if (type === 'document') return url.href === target && [dynamic, challenge].includes(target);
  if (target !== dynamic) return false;
  return (type === 'script' && /^\/build\/assets\/app-[\w-]+\.js$/.test(url.pathname)) ||
    (['fetch', 'xhr'].includes(type) && url.pathname === '/ajax/products/json');
}

export function outcome(status, flagged, valid) {
  if (status === 429) return 'RATE_LIMITED';
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 407) return 'PROBE_ERROR';
  if (flagged) return 'CHALLENGE';
  if (status === 403) return 'DENIED';
  if (status !== 200) return 'HTTP_ERROR';
  return valid ? 'CONTENT' : 'UNVERIFIED';
}

// Keep the navigation status separate from a refusal on a subrequest.
// A late rate limit takes precedence over any earlier refusal.
function observe(row, status, { observed, flagged }) {
  if (observed) row.challenge_observed = true;
  if (status === 429) {
    row.rate_limited = true;
    row.stop_http = status;
  } else if (status === 401 || status === 407 || (status === 403 && !flagged)) {
    row.stop_http ??= status;
  }
}

export function finalOutcome(row, ...errors) {
  if (row.rate_limited || row.http === 429) return 'RATE_LIMITED';
  if (row.stop_http) return outcome(row.stop_http, false, false);
  if (errors.length) {
    // A rejected operation may supply a non-Error or unreadable properties.
    try {
      const [error] = errors;
      if (error?.name === 'TimeoutError') return 'TIMEOUT';
      const message = error?.message;
      if (typeof message === 'string') return browserDiagnostic(message) ?? 'PROBE_ERROR';
    } catch { /* Keep the report even when the diagnostic cannot be read. */ }
    return 'PROBE_ERROR';
  }
  // Cleanup can invalidate success but must not erase a sampling failure.
  if (['TIMEOUT', 'HTTP_ERROR', 'TLS_ERROR', 'PROBE_ERROR'].includes(row.result)) return row.result;
  if (row.challenge_observed) return 'CHALLENGE';
  if ((row.cleanup_failed || row.browser_check_failed) && row.result === 'CONTENT') return 'PROBE_ERROR';
  return row.result ?? 'PROBE_ERROR';
}

// A response event only means headers arrived. A pending or failed body
// cannot establish that the page received JSON. Do not retain payloads.
async function receivedJson(products, deadline, refused) {
  const remaining = deadline - performance.now();
  if (!products.size || remaining <= 0) return false;
  const timer = new AbortController();
  try {
    // The DOM can be ready before a dispatched request finishes.
    // Give all candidates the same remaining budget.
    const parsed = Promise.any([...products.values()].map(async ({ promise }) => {
      const response = await promise;
      if (!response || timer.signal.aborted || performance.now() >= deadline) throw new Error('NO_RESPONSE');
      const bytes = await response.body();
      if (timer.signal.aborted || performance.now() >= deadline) throw new Error('LATE_BODY');
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (data === null || typeof data !== 'object' || !Object.keys(data).length)
        throw new Error('INVALID_JSON_SHAPE');
      return true;
    })).catch(() => false);
    const valid = await Promise.race([parsed, refused, sleep(Math.ceil(remaining), false, { signal: timer.signal })]);
    return valid === true && performance.now() < deadline;
  } finally { timer.abort(); }
}

function remainingTime(deadline) {
  const ms = Math.ceil(deadline - performance.now());
  // Passing zero to Playwright would disable its timeout.
  if (ms <= 0) throw new DOMException('Browser sample expired', 'TimeoutError');
  return ms;
}

// Wait for each call separately so a late completion cannot start the next.
async function boundedStep(deadline, start, refused) {
  remainingTime(deadline);
  const timer = new AbortController();
  const expired = Symbol('expired');
  try {
    const work = start();
    const alarm = sleep(Math.max(1, Math.ceil(deadline - performance.now())), expired, { signal: timer.signal });
    const value = await Promise.race(refused ? [work, alarm, refused] : [work, alarm]);
    if (value === expired) throw new DOMException('Browser sample expired', 'TimeoutError');
    remainingTime(deadline);
    return value;
  } finally { timer.abort(); }
}

async function navigate(page, target, timeout, refused, inspect) {
  // Playwright sends the timeout to its driver. Keep a local deadline in
  // case the driver never replies, even when there are no other handles.
  const expired = Promise.withResolvers();
  const timer = setTimeout(() => expired.reject(new DOMException('Navigation expired', 'TimeoutError')), timeout);
  // Keep a goto result already settling in this turn, without waiting for
  // DOMContentLoaded on a refused request or an error document.
  const stopped = refused.then(() => new Promise(resolve => setImmediate(resolve, null)));
  try {
    // A reply can be the only source of a refusal. Inspect it even when
    // the local wait ends first and the context is still closing.
    const reply = page.goto(target, { timeout, waitUntil: 'domcontentloaded' }).then(inspect);
    return await Promise.race([reply, stopped, expired.promise]);
  } finally { clearTimeout(timer); }
}

function mitigation(value, status) {
  // Header APIs can combine repeated fields. A conflicting marker must
  // neither certify content nor turn a refusal into permission to continue.
  const flags = value?.split(',').map(token => token.trim().toLowerCase() === 'challenge') ?? [];
  const observed = flags.includes(true);
  return { observed, flagged: observed && (status !== 403 || flags.every(Boolean)) };
}

export function mediaType(value) {
  if (!value) return '';
  // Content-Type must be unambiguous. A comma in a quoted parameter is data.
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    if (quoted && value[i] === '\\') i++;
    else if (value[i] === '"') quoted = !quoted;
    else if (!quoted && value[i] === ',') return '';
  }
  return quoted ? '' : value.split(';', 1)[0].trim().toLowerCase();
}

export function homeOutcome(html) {
  const $ = load(html);
  $('script, style, template, noscript').remove();
  if (isChallenge($.html(), 'text/html')) return 'CHALLENGE';
  // Cheerio selectors also match SVG and MathML elements by local name.
  // Only HTML elements count as evidence for the practice page.
  const elements = selector => $(selector).toArray().filter(node => node.namespace === 'http://www.w3.org/1999/xhtml');
  if (!elements('h1').some(heading => /scraping/i.test($(heading).text()))) return 'UNVERIFIED';
  const base = URL.parse(elements('base[href]')[0]?.attribs.href ?? '', origin + '/');
  if (!base) return 'UNVERIFIED';
  const linked = elements('a[href]').some(anchor => {
    // URL parsing handles ASCII padding. JS trim() would also discard
    // non-breaking spaces and other characters that change the actual path.
    const href = anchor.attribs.href;
    if (!/[^\u0000-\u0020]/.test(href)) return false;
    const url = URL.parse(href, base);
    if (!url) return false;
    url.hash = '';
    return url.href === dynamic;
  });
  return linked ? 'CONTENT' : 'UNVERIFIED';
}

// Keep one referenced timer across headers and body. A pending Promise alone
// cannot keep this CLI alive, and the transport may finish after its timeout.
async function readPage(client, url, expected) {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = performance.now() + timeout;
  let http = 0;
  try {
    const pending = client.fetch(url, { signal });
    const alarm = sleep(Math.max(1, Math.ceil(deadline - performance.now())), null, { signal });
    const response = await Promise.race([pending, alarm]);
    if (!response) return { http, result: 'TIMEOUT' };
    http = response.status;
    const { flagged } = mitigation(response.headers.get('cf-mitigated'), http);
    // A known refusal needs no body, even at the boundary.
    if (http !== 200 || flagged) return { http, result: outcome(http, flagged, false) };
    if (performance.now() >= deadline) return { http, result: 'TIMEOUT' };
    if (mediaType(response.headers.get('content-type')) !== expected) return { http, result: 'UNVERIFIED' };
    const text = await Promise.race([response.text(), alarm]);
    if (text === null || performance.now() >= deadline) return { http, result: 'TIMEOUT' };
    return { http, text };
  } catch (error) {
    let result = 'PROBE_ERROR';
    try {
      if (['TimeoutError', 'ConnectTimeout', 'ReadTimeout', 'WriteTimeout', 'PoolTimeout'].includes(error?.name))
        result = 'TIMEOUT';
    } catch { /* An unreadable transport error still produces a sample. */ }
    return { http, result };
  } finally { controller.abort(); }
}

async function trustRoot(dir, pem) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const db = 'sql:' + dir;
  execFileSync('certutil', ['-N', '-d', db, '--empty-password'], { stdio: 'ignore', timeout });
  execFileSync('certutil', ['-A', '-d', db, '-n', 'diagnostic', '-t', 'C,,', '-a'],
    { input: pem, stdio: ['pipe', 'ignore', 'ignore'], timeout });
}

async function closeContext(context) {
  const timer = new AbortController();
  const deadline = performance.now() + timeout;
  try {
    const closed = await Promise.race([
      context.close().then(() => true),
      sleep(Math.max(1, Math.ceil(deadline - performance.now())), false, { signal: timer.signal })
    ]);
    return closed && performance.now() < deadline;
  } catch { return false; }
  finally { timer.abort(); }
}

async function waitForLaunch(pending, deadline, row) {
  // The driver timeout does not bound the client waiting for a reply.
  const timer = new AbortController();
  const expired = Symbol('launch timeout');
  try {
    const alarm = sleep(Math.max(1, Math.ceil(deadline - performance.now())), expired, { signal: timer.signal });
    const context = await Promise.race([pending, alarm]);
    if (context !== expired) return context;
    // We cannot confirm shutdown. Stop the run and close a late context
    // without letting it reach page setup or mutate the completed report.
    row.cleanup_failed = true;
    void pending.then(closeContext, () => {});
    throw new DOMException('Browser launch expired', 'TimeoutError');
  } finally { timer.abort(); }
}

// An update to either installation can invalidate the comparison, even
// when the running browser still reports the expected version.
function checkInstallations(builds, row) {
  if (row.browser_check_failed) return false;
  for (const build of builds) {
    try { build.recheck(); }
    catch {
      row.browser_check_failed = build.backend;
      return false;
    }
  }
  return true;
}

async function visit(files, target, { server, pem, rules, dispatch, builds }, row) {
  const home = await mkdtemp(join(tmpdir(), 'practice-check-'));
  const profile = join(home, 'profile');
  const chrome = files.backend === 'chromium';
  const routes = new AbortController();
  let context, observedHttp, documentFailure;
  let observing = true;
  try {
    if (pem) {
      const dirs = chrome ? [join(home, '.pki/nssdb'), join(home, 'data/pki/nssdb')] : [profile];
      for (const dir of dirs) await trustRoot(dir, pem);
    }
    if (!checkInstallations(builds, row)) return;
    const launchDeadline = performance.now() + timeout;
    const launch = (chrome ? chromium : firefox).launchPersistentContext(profile, {
      executablePath: files.executable, proxy: { server }, headless: true, timeout,
      env: { HOME: home, XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
        XDG_CONFIG_HOME: join(home, 'config'), PATH: process.env.PATH, LANG: 'en_US.UTF-8' },
      ignoreHTTPSErrors: false, serviceWorkers: 'block', acceptDownloads: false,
      ...(chrome ? { args: ['--disable-quic', '--disable-background-networking'] } :
        { firefoxUserPrefs: { 'network.dns.disablePrefetch': true, 'network.prefetch-next': false,
          'app.update.auto': false, 'media.peerconnection.enabled': false, 'network.captive-portal-service.enabled': false } })
    });
    context = await waitForLaunch(launch, launchDeadline, row);
    // Keep the handle for finally even if the reply beat a delayed timer.
    remainingTime(launchDeadline);
    if (context.browser()?.version() !== files.version) throw new Error('WRONG_BUILD');
    row.version = files.version;
    if (!checkInstallations(builds, row)) return;
    const deadline = performance.now() + 45000;
    const page = context.pages()[0] ?? await boundedStep(deadline, () => context.newPage());
    let count = 0, navigation, requestDeadline = 0;
    const products = new Map();
    const refused = Promise.withResolvers();
    await boundedStep(deadline, () => context.routeWebSocket('**/*', socket => socket.close()));
    const handleRoute = async route => {
      const request = route.request();
      try {
        if (!requestDeadline || routes.signal.aborted || request.frame() !== page.mainFrame() || !permitted(target, request, rules) || ++count > 5)
          return await route.abort();
        if (request.resourceType() === 'document') {
          // Do not combine evidence from a reload with the initial navigation.
          if (navigation) return await route.abort();
          navigation = request;
        }
        if (!navigation) return await route.abort();
        const product = new URL(request.url()).pathname === '/ajax/products/json';
        const sent = await dispatch(async () => {
          if (product) products.set(request, { ...Promise.withResolvers(), response: null });
          await route.continue();
          return true;
        }, routes.signal, deadline, now => now < requestDeadline);
        if (!sent) await route.abort();
      } catch {
        products.get(request)?.resolve(null);
        await route.abort().catch(() => {});
      }
    };
    await boundedStep(deadline, () => context.route('**/*', handleRoute));
    page.on('requestfailed', request => products.get(request)?.resolve(null));
    page.on('requestfinished', request => {
      const product = products.get(request);
      if (product) product.resolve(product.response);
    });
    // The response event and goto can deliver the same Playwright object
    // in either order. Only events may supply product response bodies.
    const seen = new WeakMap();
    const inspect = response => {
      if (!response || !observing) return null;
      if (seen.has(response)) return seen.get(response);
      const headers = response.headers();
      const status = response.status();
      const marker = mitigation(headers['cf-mitigated'], status);
      observe(row, status, marker);
      const request = response.request();
      const main = !!navigation && request === navigation && response.url() === target;
      if (main) {
        observedHttp = status;
        if (status !== 200 || marker.flagged) documentFailure = outcome(status, marker.flagged, false);
      }
      if (row.stop_http || documentFailure) {
        routes.abort();
        refused.resolve(null);
      }
      const info = { headers, status, marker, request, main };
      seen.set(response, info);
      return info;
    };
    page.on('response', response => {
      const info = inspect(response);
      if (!info) return;
      const { headers, status, marker, request } = info;
      const product = products.get(request);
      if (!product) return;
      // A request can still fail after headers. Only requestfinished can
      // release the response for body validation.
      if (!marker.flagged && status === 200 &&
          /^application\/(?:[\w.+-]+\+)?json$/.test(mediaType(headers['content-type']))) {
        product.response = response;
      } else product.resolve(null);
    });
    if (!checkInstallations(builds, row)) return;
    requestDeadline = Math.min(deadline, performance.now() + 35000);
    const navigationTimeout = remainingTime(requestDeadline);
    let reply;
    try {
      reply = await navigate(page, target, navigationTimeout, refused.promise, inspect);
    } catch (error) {
      // Read diagnostic getters once. A late refusal may still take precedence.
      row.result = finalOutcome(row, error);
      return;
    }
    if (reply) row.http = reply.status;
    if (row.stop_http) return;
    if (documentFailure) {
      row.result = documentFailure;
      return;
    }
    // A delayed timer can lose the race to an already overdue reply.
    // Only a timely navigation unlocks the rest of the sample budget.
    remainingTime(requestDeadline);
    requestDeadline = deadline;
    row.http ??= 0;
    const flagged = reply?.marker.flagged;
    if (reply?.main && row.http === 200 && !flagged && page.url() === target) {
      remainingTime(deadline);
      // Filter before choosing the first candidate and again at the snapshot.
      // innerText alone can still return text for an entirely hidden element.
      const locator = page.locator(target === dynamic ? '.product-name:visible' : 'h2:visible');
      if (target === dynamic) {
        await boundedStep(deadline, () => locator.first().waitFor({ timeout: remainingTime(deadline) }), refused.promise);
        if (row.stop_http) return;
      }
      const texts = await boundedStep(deadline, () => locator.allInnerTexts(), refused.promise);
      // Freeze the eligible requests at the DOM snapshot. Cancel queued
      // routes before they consume pacing slots in the following sample.
      routes.abort();
      if (row.stop_http) return;
      if (target === dynamic) {
        row.records = texts.filter(name => typeof name === 'string' && name.trim()).length;
        row.json_received = await receivedJson(products, deadline, refused.promise);
      } else {
        row.records = texts.filter(t => /bypassed.*antibot challenge/i.test(t)).length;
      }
    }
    row.result = outcome(row.http, flagged, performance.now() < deadline && page.url() === target && row.records > 0 &&
      (target !== dynamic || row.json_received));
  } finally {
    routes.abort();
    if (context && !await closeContext(context)) row.cleanup_failed = true;
    observing = false;
    if (!row.http && observedHttp !== undefined) row.observed_http = observedHttp;
    if (row.result === 'TIMEOUT' && documentFailure) row.result = documentFailure;
    try { await rm(home, { recursive: true, force: true }); }
    catch { row.cleanup_failed = true; }
    checkInstallations(builds, row);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'use-https-proxy': { type: 'boolean' }, 'use-node-extra-ca': { type: 'boolean' },
    'browser-manifest': { type: 'string' }, report: { type: 'string' }
  } });
  if (!values['use-https-proxy'] || !isAbsolute(values.report ?? '') || values.report.endsWith(sep)
      || !isAbsolute(values['browser-manifest'] ?? ''))
    throw new Error('INVALID_OPTIONS');
  const proxy = endpoint(process.env.HTTPS_PROXY);
  let pem;
  if (values['use-node-extra-ca']) {
    const roots = getCACertificates('extra');
    if (roots.length !== 1 || !new X509Certificate(roots[0]).ca) throw new Error('INVALID_ROOT');
    pem = roots[0];
  }
  const resolveBrowser = browserFileResolver(values['browser-manifest']);
  const files = await Promise.all(['chromium', 'camoufox'].map(resolveBrowser));
  // Reject an occupied destination before sending anything. The final link
  // also refuses a file created by another writer during the run.
  try {
    await lstat(values.report);
    throw new Error('REPORT_EXISTS');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const folder = await mkdtemp(join(dirname(values.report), '.practice-report-'));
  try {
    // The first inventory may have changed while checking the second.
    for (const build of files) build.recheck();
    const report = await diagnose(files, proxy, pem);
    const staged = join(folder, 'report.json');
    const data = Buffer.from(JSON.stringify(report, null, 2) + '\n');
    await writeFile(staged, data, { mode: 0o600, flag: 'wx' });
    if (!(await readFile(staged)).equals(data)) throw new Error('INCOMPLETE_REPORT');
    await link(staged, values.report);
    return report.samples.length === 9 && report.samples.every(row => row.result === 'CONTENT') ? 0 : 1;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function delayMilliseconds(value) {
  // Round the original decimal up once. Converting seconds to a double first
  // can lose a nonzero tail above 10 s, or add a millisecond to e.g. 2.007.
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return Infinity;
  const [seconds, fraction = ''] = value.split('.');
  return Number(seconds) * 1000 + Number(fraction.slice(0, 3).padEnd(3, '0')) +
    Number(/[1-9]/.test(fraction.slice(3)));
}

export function crawlInterval(text) {
  // robots-parser 3.1.2 retains only the last numeric delay. Mirror its
  // nonstandard directive groups, keeping the strictest delay for each match.
  const delays = new Map();
  const group = new Set();
  let readingAgents = false;
  for (const line of text.split(/[\r\n]/)) {
    if (line.trimStart().startsWith('<')) throw new Error('ROBOTS');
    const directive = line.split('#', 1)[0];
    const colon = directive.indexOf(':');
    if (colon < 0) continue;
    const name = directive.slice(0, colon).trim().toLowerCase();
    if (!name) continue;
    const value = directive.slice(colon + 1).trim();
    if (name === 'user-agent') {
      if (!readingAgents) group.clear();
      const token = value.toLowerCase().match(/^(?:\*|[a-z_-]+)/)?.[0];
      if (token === agent || token === '*') {
        group.add(token);
        if (!delays.has(token)) delays.set(token, 0);
      }
    } else if (name === 'crawl-delay' && group.size) {
      const ms = delayMilliseconds(value);
      for (const token of group) delays.set(token, Math.max(delays.get(token), ms));
    }
    readingAgents = name === 'user-agent';
  }
  // An explicit agent group takes precedence even when it has no delay.
  return Math.max(1500, delays.get(agent) ?? delays.get('*') ?? 0);
}

async function diagnose(files, proxy, pem) {
  const client = new Impit({ proxyUrl: proxy, timeout, http3: false, followRedirects: false,
    ignoreTlsErrors: false, vanillaFallback: false });
  const started = new Date().toISOString();
  const robots = await readPage(client, robotsUrl, 'text/plain');
  // A truncated policy could omit a disallow rule or a longer crawl delay.
  if (robots.result || robots.text.length > maxPolicyLength) throw new Error('ROBOTS');
  const interval = crawlInterval(robots.text);
  if (interval > 10000) throw new Error('POLICY');
  const policy = robotsParser(robotsUrl, robots.text);
  const rules = url => policy.isAllowed(url, agent) === true;
  if ((policy.getCrawlDelay(agent) ?? 0) > interval / 1000 ||
      ![origin + '/', dynamic, challenge].every(rules)) throw new Error('POLICY');
  let due = performance.now() + interval;
  const dispatch = async (start, signal, deadline = Infinity, canSend = () => true) => {
    while (!signal?.aborted) {
      const now = performance.now();
      if (now >= deadline || due >= deadline || !canSend(now)) return false;
      if (now >= due) {
        // Start in this turn. Charge any synchronous dispatch delay before
        // another waiter can run, without waiting for the response.
        try { return start(); }
        finally { due = performance.now() + interval; }
      }
      await sleep(Math.ceil(due - now), undefined, { signal });
    }
    return false;
  };
  const home = await dispatch(() => readPage(client, origin + '/', 'text/html'));
  let result = home.result;
  try { result ??= homeOutcome(home.text); }
  catch { result = 'PROBE_ERROR'; }
  const rows = [{ kind: 'static', backend: 'impit', http: home.http, result }];
  if (rows[0].result === 'CONTENT') {
    const settings = { server: proxy, pem, rules, dispatch, builds: files };
    trials: for (const [index, url] of [dynamic, challenge, challenge, challenge].entries()) for (const build of files) {
      const start = performance.now();
      const row = { kind: index ? 'challenge' : 'dynamic', backend: build.backend, repeat: index || 1,
        started_at: new Date().toISOString(), records: 0 };
      rows.push(row);
      try {
        await visit(build, url, settings, row);
        row.result = finalOutcome(row);
      } catch (error) { row.result = finalOutcome(row, error); }
      row.elapsed_ms = Math.floor(performance.now() - start);
      if (row.browser_check_failed || row.cleanup_failed ||
          ['RATE_LIMITED', 'AUTH_REQUIRED', 'DENIED', 'PROBE_ERROR'].includes(row.result)) break trials;
    }
  }
  return { diagnostic_only: true, collector_executed: false, acceptance: 'NOT_EVALUATED',
    site: origin, via: 'explicit loopback HTTP proxy', tls_verify: true, temporary_extra_root: !!pem,
    robots_http: robots.http, min_interval_ms: interval, started_at: started, finished_at: new Date().toISOString(),
    platform: process.platform, arch: process.arch, versions: versions(), samples: rows };
}

if (import.meta.main) {
  // Even if the event loop drains during an unfinished operation, success
  // requires a completed report and successful staging cleanup.
  process.exitCode = 2;
  main().then(code => { process.exitCode = code; }, () => {
    process.stderr.write('Practice network probe failed. Check opt-in, local proxy, trusted CA, builds, policy and output path.\n');
  });
}
