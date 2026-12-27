import { canonicalJson } from '../contracts/hash.js';
import { rejectReflection } from '../config/credentials.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { MIMEType } from 'node:util';
import { CookieJar } from 'tough-cookie';
import { collectorIdentity } from '../contracts/client-identity.js';
import robotsParser from 'robots-parser';
import { load } from 'cheerio';
import { clearTemplateContents } from '../adapters/html.js';
import { Impit, type ImpitResponse } from 'impit';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError, abortError, checkAbort, httpRejection, isHttpRedirect, safeError } from '../contracts/errors.js';
import { checkedUrl } from '../config/index.js';
import { GuardProxy } from './guard-proxy.js';
import { HttpExchange } from './http-exchange.js';
import { ResourceScope, type CleanupFailure } from '../core/resource-scope.js';
import { classifyStorage } from '../storage/storage-owner.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';

export interface PaceState {
  interval?(origin: string): number;
  setCrawlDelay?(origin: string, ms: number): void;
  get(origin: string): number;
  set(origin: string, value: number): void;
  dispatched?(origin: string, value: number, reservedAt: number): void;
  checkCooldown?(): void;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  limited?(retryAfterMs: number | null): void;
}
function crawlDelayMs(policy: ReturnType<typeof robotsParser> | undefined): number {
  const seconds = policy?.getCrawlDelay('web-collector-core') ?? 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(seconds * 1000)));
}
type PaceOptions = { beforeWait: () => void; prepareOnly: boolean };
export interface HttpPage { screenshot?: Buffer; url: string; status: number; media_type: string; text: string; retry_after: string | null }
export function retryAfter(value: string | null): number | null {
  if (!value) return null;
  value = value.trim();
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  // RFC 9110 §5.6.7. Convert the two legacy forms to IMF-fixdate in UTC.
  // Date.parse alone treats asctime as local time and rolls invalid days forward.
  const now = Date.now();
  const asc = /^([A-Za-z]{3}) ([A-Za-z]{3}) ([ \d]\d) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value);
  const old = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d\d)-([A-Za-z]{3})-(\d\d) (\d\d:\d\d:\d\d) GMT$/.exec(value);
  if (asc) {
    value = asc[1] + ', ' + asc[3]!.replace(' ', '0') + ' ' + asc[2] + ' ' + asc[5] + ' ' + asc[4] + ' GMT';
  } else if (old) {
    const cutoff = new Date(now);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    const year = cutoff.getUTCFullYear();
    const candidate = year - ((year - Number(old[4])) % 100);
    const format = (y: number) => old[1]!.slice(0, 3) + ', ' + old[2] + ' ' + old[3] + ' ' + y + ' ' + old[5] + ' GMT';
    value = format(candidate);
    if (Date.parse(value) > cutoff.getTime()) value = format(candidate - 100);
  }
  if (!/^[A-Za-z]{3}, \d\d [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(value)) return null;
  const date = new Date(value);
  return date.toUTCString() === value ? Math.max(0, date.getTime() - now) : null;
}
export function isChallenge(text: string, media: string): boolean {
  if (!media.includes('html')) return false;
  // Inspect rendered elements, not strings inside scripts/articles describing a challenge.
  const $ = load(text);
  clearTemplateContents($);
  return /^(just a moment|verify you are human|attention required)/i.test($('title').text().trim()) ||
    $('#challenge-form, #cf-challenge-running, #cf-challenge-stage, .cf-browser-verification').length > 0;
}
// Keep the header-time decision with the page so callers still receive the
// final URL and status. A delayed cleanup must not shorten an HTTP-date delay.
const receivedFailure = Symbol('receivedFailure');
export function statusError(page: HttpPage): CollectorError | null {
  if (receivedFailure in page && page[receivedFailure] instanceof CollectorError) return page[receivedFailure];
  const rejection = httpRejection(page.status);
  if (rejection?.code !== 'RATE_LIMITED' && rejection?.code !== 'AUTH_REQUIRED' && isChallenge(page.text, page.media_type))
    return new CollectorError('BLOCKED', 'validation', 'A challenge page was detected; no content was accepted.');
  return rejection && new CollectorError(rejection.code, 'http', rejection.message, rejection.retryable,
    rejection.code === 'RATE_LIMITED' ? retryAfter(page.retry_after) : null);
}

const missingRobots = (status: number) => status === 404 || status === 410;

function responseCharset(contentType: string): string {
  const start = contentType.indexOf(';');
  if (start < 0) return 'utf-8';
  // Parse just the parameters, even for a missing or malformed media type.
  // MIMEType handles quoted values and escapes. Keep accepting whitespace
  // around the equals sign and single-quoted labels from older servers.
  const params = contentType.slice(start).replace(/;\s*charset\s*=\s*/gi, ';charset=');
  const label = new MIMEType('text/plain' + params).params.get('charset')?.trim();
  return label?.replace(/^'(.+)'$/, '$1') || 'utf-8';
}

export class ImpitBackend {
  private client?: Impit;
  private readonly proxy: GuardProxy;
  private readonly proxies = new Map<GuardProxy, () => Promise<void>>();
  private readonly idle: { proxy: GuardProxy; client: Impit }[] = [];
  private readonly robots = new Map<string, ReturnType<typeof robotsParser>>();
  private readonly lastRequest = new Map<string, number>();
  network_requests = 0;
  private readonly owner = new ResourceScope();
  private readonly operations = new OperationGroup();
  private readonly stopped = new AbortController();
  private readonly startOnce = onceAsync(() => this.operations.run(async () => {
    const { client } = await this.startTransport(this.proxy, this.stopped.signal);
    checkAbort(this.stopped.signal);
    this.client = client;
  }));
  private readonly finish = onceAsync(async () => {
    const failure = decideCleanup(undefined, await this.owner.close()); if (failure) throw failure;
  });
  constructor(private readonly source: SourceConfig, readonly cookieJar = new CookieJar(), private readonly onRequest: (check: () => void) => void = check => check(), private readonly paceState?: PaceState, private readonly credential?: string,
    private readonly sessionHeaders?: (status: number) => void) {
    this.proxy = this.registerProxy();
    this.owner.defer('stop', () => { this.operations.stop(); this.stopped.abort(new CollectorError('CANCELLED', 'http', 'The HTTP backend is closing.')); }, 0);
    // Interrupt every listener before joining any outstanding DNS callback.
    // task starts immediately and reports failures in registration order.
    this.owner.defer('stop-proxies', () => {
      for (const release of this.proxies.values()) this.owner.task('proxy', release, 10);
      this.proxies.clear();
    }, 10);
    this.owner.defer('operations', () => this.operations.drain(), 20);
    // Impit has no public close/dispose API. Drop our reference after operations
    // finish; do not claim deterministic native client pool destruction.
    this.owner.defer('client-reference', () => { this.client = undefined; this.idle.length = 0; }, 30);
  }
  private createClient(proxy: GuardProxy): Impit {
    return new Impit({ browser: this.source.http.browser, proxyUrl: proxy.url,
      http3: false, followRedirects: false, ignoreTlsErrors: false, vanillaFallback: false });
  }
  private registerProxy(): GuardProxy {
    checkAbort(this.stopped.signal);
    const proxy = new GuardProxy(this.source);
    this.proxies.set(proxy, onceAsync(async () => {
      await proxy.close();
      // Forget successful rollbacks. Replay failed cleanup on backend close.
      this.proxies.delete(proxy);
    }));
    return proxy;
  }
  private async startTransport(proxy: GuardProxy, signal: AbortSignal, startupFailure?: (error: unknown) => CollectorError) {
    const release = this.proxies.get(proxy)!;
    const interrupt = () => { void release(); };
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      checkAbort(signal);
      await proxy.start();
      checkAbort(signal);
      const client = this.createClient(proxy);
      // A reentrant abort can already have closed this listener.
      checkAbort(signal);
      return { proxy, client };
    } catch (error) {
      const failure = startupFailure?.(error);
      try { await release(); }
      catch (cleanup) {
        throw decideCleanup(failure ?? safeError(error), [{ resource: 'proxy', error: cleanup }]);
      }
      throw failure ?? error;
    } finally {
      signal.removeEventListener('abort', interrupt);
    }
  }
  start(): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.reject(abortError(this.stopped.signal));
    return this.startOnce();
  }
  close(): Promise<void> { return this.finish(); }
  pace(url: URL, signal: AbortSignal, observedRedirectAt = 0, options?: PaceOptions): Promise<void> {
    return this.operations.run(() => this.waitForPace(url, AbortSignal.any([signal, this.stopped.signal]), observedRedirectAt, options));
  }
  private paceDue(url: URL, observedRedirectAt = 0): number {
    const delay = Math.max(this.source.limits.min_interval_ms, this.paceState?.interval?.(url.origin) ?? 0,
      crawlDelayMs(this.robots.get(url.origin)));
    return Math.max(this.paceState?.get(url.origin) ?? this.lastRequest.get(url.origin) ?? 0, observedRedirectAt) + delay;
  }
  private recordPace(url: URL): number {
    const now = Date.now();
    this.lastRequest.set(url.origin, now);
    this.paceState?.set(url.origin, now);
    return now;
  }
  private async waitForPace(url: URL, signal: AbortSignal, observedRedirectAt: number, options?: PaceOptions): Promise<void> {
    checkAbort(signal);
    for (;;) {
      const remaining = this.paceDue(url, observedRedirectAt) - Date.now();
      if (remaining <= 0) break;
      this.paceState?.checkCooldown?.();
      options?.beforeWait();
      // Node clamps an overflowing timer to 1 ms. Chunk long source delays
      // without shortening them, and keep the caller's deadline/cancel active.
      const ms = Math.min(remaining, 2147483647);
      if (this.paceState?.wait) await this.paceState.wait(ms, signal);
      else try { await sleep(ms, undefined, { signal }); } catch { throw abortError(signal); }
    }
    checkAbort(signal); this.paceState?.checkCooldown?.();
    if (!options?.prepareOnly) this.recordPace(url);
  }
  ensureRobots(url: URL, signal: AbortSignal, dispatchSignal?: AbortSignal): Promise<void> {
    return this.operations.run(() => this.checkRobots(url, AbortSignal.any([signal, this.stopped.signal]), dispatchSignal));
  }
  private async checkRobots(url: URL, signal: AbortSignal, dispatchSignal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (!this.source.respect_robots_txt) return;
    if (!this.robots.has(url.origin)) {
      const robotsUrl = new URL('/robots.txt', url.origin).href;
      // ensureRobots owns this operation, including all anonymous redirects.
      const response = await this.fetchPage(robotsUrl, signal, false, Math.min(this.source.limits.max_response_bytes, 524288),
        { robotsRequest: true, dispatchSignal });
      if (!missingRobots(response.status)) {
        const error = statusError(response);
        if (error) throw error;
        if (response.media_type.includes('html')) throw new CollectorError('POLICY_DENIED', 'robots', 'robots.txt returned HTML instead of a robots policy.');
      }
      const policy = robotsParser(robotsUrl, missingRobots(response.status) ? '' : response.text);
      // Even the wait for the first target can be interrupted. Only a
      // successful policy refresh may replace the previous interval.
      this.paceState?.setCrawlDelay?.(url.origin, crawlDelayMs(policy));
      this.robots.set(url.origin, policy);
    }
    if (this.robots.get(url.origin)!.isAllowed(url.href, 'web-collector-core') === false)
      throw new CollectorError('POLICY_DENIED', 'robots', 'robots.txt disallows this target.');
  }
  fetch(input: string, runSignal: AbortSignal, checkRobots = true, byteLimit = this.source.limits.max_response_bytes): Promise<HttpPage> {
    return this.operations.run(() => this.fetchPage(input, AbortSignal.any([runSignal, this.stopped.signal]), checkRobots, byteLimit));
  }
  private async fetchPage(input: string, runSignal: AbortSignal, checkRobots: boolean, byteLimit: number,
    { robotsRequest = false, dispatchSignal }: { robotsRequest?: boolean; dispatchSignal?: AbortSignal } = {}): Promise<HttpPage> {
    const owner = new ResourceScope(), deadline = new AbortController();
    // Redirects share one transport budget. Local pacing and an independent
    // robots fetch use the run deadline and remain interruptible throughout.
    const expire = () => deadline.abort(new CollectorError('TIMEOUT', 'http', 'HTTP request exceeded its deadline.', true));
    let remaining = this.source.limits.http_timeout_ms;
    let activeSince: number | undefined = performance.now();
    let timeout = setTimeout(expire, remaining);
    owner.defer('deadline', () => clearTimeout(timeout));
    const signal = AbortSignal.any([runSignal, deadline.signal]);
    // A page can close while a robots hop is pacing or returning a redirect.
    // Stop admission for each hop without aborting a response already on the wire.
    const admission = dispatchSignal ? AbortSignal.any([signal, dispatchSignal]) : signal;
    // Synchronous work and already-buffered reads can starve the timer.
    // Only dispatch checks admission. In-flight robots responses must still
    // be processed when the page that initiated them closes.
    const checkElapsed = () => {
      if (activeSince !== undefined && performance.now() - activeSince >= remaining) expire();
    };
    const checkTransport = () => {
      checkElapsed();
      checkAbort(admission);
    };
    // An extra listener is started under this request's clock. Select the
    // failure before rollback so a slow close cannot consume its budget.
    let rollingBack = false;
    const startupFailure = (error: unknown) => {
      rollingBack = true;
      clearTimeout(timeout);
      return this.failure(error, runSignal, deadline.signal, undefined, checkElapsed);
    };
    const suspend = () => {
      if (activeSince === undefined) return;
      clearTimeout(timeout);
      remaining -= performance.now() - activeSince;
      activeSince = undefined;
      if (remaining <= 0) expire();
      checkAbort(signal);
    };
    let primary: CollectorError | undefined;
    try {
      let url = checkedUrl(input, this.source);
      // Internal robots fetches always use anonymous GET, including redirects.
      const spec = checkRobots ? this.source.http_request : undefined;
      const method = spec?.method ?? 'GET', credential = checkRobots ? this.credential : undefined;
      const updateSession = !robotsRequest && !credential;
      if (spec?.method === 'POST' && spec.endpoint !== url.href)
        throw new CollectorError('POLICY_DENIED', 'http', 'POST endpoint is outside the declared scope.');
      for (let redirects = 0; ; redirects++) {
        checkAbort(admission);
        if (checkRobots) {
          if (this.source.respect_robots_txt && !this.robots.has(url.origin)) suspend();
          await this.ensureRobots(url, signal);
        }
        const markDispatched = this.paceState?.dispatched;
        const headers: Record<string, string> = {};
        if (this.source.identify_collector) headers['user-agent'] = collectorIdentity;
        const prepare = async () => {
          await this.pace(url, admission, 0, { beforeWait: suspend, prepareOnly: !!markDispatched });
          if (activeSince === undefined) {
            activeSince = performance.now();
            timeout = setTimeout(expire, Math.ceil(remaining));
          }
          if (checkRobots && !credential) {
            const cookie = await this.cookieJar.getCookieString(url.href);
            if (cookie) headers.cookie = cookie;
            else delete headers.cookie;
          }
        };
        await prepare();
        this.proxy.last_error = null;
        if (credential) headers.authorization = 'Bearer ' + credential;
        if (spec?.method === 'POST') headers['content-type'] = 'application/json';
        checkAbort(admission);
        const body = spec?.method === 'POST' ? { body: canonicalJson(spec.json) } : {};
        // Concurrent hops to the same origin need separate listeners.
        const primaryTransfer = this.proxy.openExchange(url, signal);
        const extra = primaryTransfer ? undefined : this.idle.pop() ?? await this.startTransport(this.registerProxy(), admission, startupFailure);
        const transfer = primaryTransfer ?? extra!.proxy.openExchange(url, signal)!;
        const proxyError = () => transfer.error ?? (extra?.proxy ?? this.proxy).last_error;
        const exchange = new HttpExchange(signal);
        let completed: HttpPage | undefined;
        let rejected: { page: HttpPage; error: CollectorError } | undefined;
        const failures: CleanupFailure[] = [];
        const observeHeaders = async (response: ImpitResponse) => {
          const failure = proxyError();
          if (failure) throw failure;
          // A failed optional header read cannot make an observed rejection
          // retryable. Keep processing independent headers and retain the cause.
          const denied = response.status === 401 || response.status === 429;
          const readHeader = <T>(resource: string, read: () => T, fallback: T): T => {
            try { return read(); }
            catch (error) {
              if (!denied || error instanceof CollectorError) throw error;
              failures.push({ resource, error });
              return fallback;
            }
          };
          // Remember a required invalidation before header parsing or the
          // pacing write can fail. The caller clears the session after close.
          const invalidate = updateSession && response.status === 401 && this.source.session_clear_on_auth_failure;
          if (invalidate) this.sessionHeaders?.(401);
          if (denied) {
            const retry_after = readHeader('retry-after', () => response.headers.get('retry-after'), null);
            const page = { url: url.href, status: response.status, media_type: '', text: '', retry_after };
            rejected = { page, error: statusError(page)! };
            if (response.status === 429) this.paceState?.limited?.(rejected.error.retry_after_ms);
          }
          // A response proves dispatch completed; keep later arrivals conservatively
          // spaced even when journal fsync delayed the previous request.
          this.recordPace(url);
          // Target responses may expire existing cookies even on 401 or 429.
          if (updateSession) {
            const cookies = readHeader('set-cookie', () => response.headers.getSetCookie(), []);
            // A later store failure must not lose an earlier expiry on disk.
            let notified = invalidate;
            for (const value of cookies) {
              try { await this.cookieJar.setCookie(value, url.href, { ignoreError: true }); }
              catch (error) { throw classifyStorage(error); }
              if (!notified) { this.sessionHeaders?.(response.status); notified = true; }
            }
            if (!notified && response.status === 401) this.sessionHeaders?.(401);
          }
        };
        // Dispatch and response headers are still inside the active budget.
        // HEAD ends at the headers. Other final responses need a timely EOF.
        let awaitingTransport = true;
        let connectingHttps = false;
        let errorStatus: number | undefined;
        let dispatchFailure: CollectorError | undefined;
        try {
          let headerWork: Promise<void> | undefined;
          let response: ImpitResponse | undefined;
          try {
            response = await exchange.receive(async signal => {
              // A peer can start during cookie lookup or listener startup.
              // Recheck after every await and refresh cookies after waiting.
              // Keep the final check, journal writes and handoff synchronous.
              let reservedAt = 0;
              if (markDispatched) {
                while (this.paceDue(url) > Date.now()) await prepare();
                checkTransport();
                this.paceState?.checkCooldown?.();
                reservedAt = this.recordPace(url);
              }
              this.onRequest(checkTransport);
              this.network_requests++;
              const dispatchedAt = Date.now();
              let pending: Promise<ImpitResponse>;
              try {
                connectingHttps = url.protocol === 'https:';
                pending = (extra?.client ?? this.client!).fetch(url.href, { method, redirect: 'manual', signal, headers, ...body,
                  timeout: this.source.limits.http_timeout_ms });
              } finally {
                // Persist the handoff before yielding, even without headers.
                // A failed write must not orphan a live response or its body.
                try { markDispatched?.(url.origin, dispatchedAt, reservedAt); }
                catch (error) { dispatchFailure = classifyStorage(error); }
              }
              const reply = await pending;
              connectingHttps = false;
              // A stop can close the exchange before it hands us the body.
              // Start header work on arrival, but always give the owner the
              // response to release, even if processing the headers fails.
              headerWork = observeHeaders(reply);
              void headerWork.catch(() => {});
              return reply;
            });
          } catch (error) {
            if (!headerWork || !signal.aborted || error instanceof CollectorError) throw error;
          } finally { await headerWork; }
          // Keep header effects such as 429, but do not read an unusable body.
          if (dispatchFailure) throw dispatchFailure;
          checkAbort(runSignal);
          // A transport deadline cannot turn a received 401/429 into a retry.
          if (rejected) return rejected.page;
          checkElapsed();
          if (!response || signal.aborted) throw abortError(signal);
          const failure = proxyError();
          if (failure) throw failure;
          const status = response.status;
          if (isHttpRedirect(status)) {
            if (credential || method === 'POST')
              throw new CollectorError('POLICY_DENIED', 'http', 'Credentialed and POST requests cannot redirect.');
            if (redirects >= this.source.limits.max_redirects) throw new CollectorError('REDIRECT_LIMIT', 'http', 'Redirect limit reached.');
            const location = response.headers.get('location');
            if (!location) throw new CollectorError('CONTENT_INVALID', 'http', 'Redirect has no Location header.');
            let next: URL;
            try { next = new URL(location, url); } catch { throw new CollectorError('CONTENT_INVALID', 'http', 'Redirect has an invalid Location.'); }
            url = checkedUrl(next.href, this.source); continue;
          }
          if (method === 'HEAD') {
            // The headers describe a GET representation. Do not acquire a
            // reader for it. The exchange still owns the unused stream.
            awaitingTransport = false;
            const metadata = { status, content_type: response.headers.get('content-type'),
              content_length: response.headers.get('content-length'), last_modified: response.headers.get('last-modified') };
            rejectReflection(metadata, credential);
            completed = { url: url.href, status, media_type: 'application/json',
              text: JSON.stringify(metadata), retry_after: response.headers.get('retry-after') };
            return completed;
          }
          // Followed redirects have already continued. Other 3xx responses
          // are final rejections even if the body stream breaks. Never cache
          // a truncated robots response as an absent policy.
          if (httpRejection(status) && !(robotsRequest && missingRobots(status))) errorStatus = status;
          const chunks = await exchange.read(response, byteLimit, checkElapsed);
          awaitingTransport = false;
          const contentType = response.headers.get('content-type') ?? '';
          let text: string;
          try {
            // A bodyless response has no bytes to decode. If a server does
            // send data on 205, still validate the actual bytes strictly.
            const empty = (status === 204 || status === 205 || status === 304) && chunks.every(chunk => !chunk.byteLength);
            text = empty ? '' : new TextDecoder(responseCharset(contentType), { fatal: true }).decode(Buffer.concat(chunks));
          }
          catch { throw new CollectorError('PARSE_ERROR', 'decode', 'Response encoding is unsupported or malformed.'); }
          rejectReflection(text, credential);
          completed = { url: url.href, status, media_type: contentType.split(';')[0]!.trim().toLowerCase(), text,
            retry_after: response.headers.get('retry-after') };
          return completed;
        } catch (error) {
          if (dispatchFailure && error !== dispatchFailure)
            failures.push({ resource: 'dispatch-pace', error: dispatchFailure });
          const proxy = proxyError();
          const failure = this.failure(error, runSignal, deadline.signal, proxy, awaitingTransport ? checkElapsed : undefined, connectingHttps);
          // A generic body read failure must not turn a known HTTP rejection
          // into a network retry. Preserve explicit errors, stops and deadlines.
          if (awaitingTransport && errorStatus !== undefined && !proxy && !runSignal.aborted &&
              failure !== error && failure.code === 'NETWORK_ERROR') {
            const page = { url: url.href, status: errorStatus, media_type: '', text: '', retry_after: null };
            rejected = { page, error: statusError(page)! };
            failures.push({ resource: 'read', error: failure });
            return page;
          }
          primary = failure;
          throw primary;
        } finally {
          // Body cancellation is secondary to an observed HTTP rejection.
          // A failed write still takes precedence over the response.
          // A throwing transfer release must not discard the stream report.
          try { failures.push(...await exchange.close()); }
          catch (error) { failures.push({ resource: 'exchange', error }); }
          try {
            transfer.close();
            if (extra) this.idle.push(extra);
          } catch (error) {
            failures.push({ resource: 'transfer', error });
            // Only the dedicated listener can be retired here. Other
            // origins may still be using the primary proxy.
            if (extra) {
              try { await this.proxies.get(extra.proxy)?.(); }
              catch (error) { failures.push({ resource: 'proxy', error }); }
            }
          }
          // A caller stop during release is still binding, even if the read
          // already failed. A failed storage operation takes priority.
          if (runSignal.aborted) {
            const stop = abortError(runSignal);
            primary = decideOperationFailure(undefined, primary ?? stop, stop);
          }
          // Normally the caller classifies the decoded page. If release failed,
          // preserve any rejection before choosing the cleanup outcome. Missing
          // robots policies count as success and still require a clean release.
          if (completed && failures.length && !primary && !(robotsRequest && missingRobots(completed.status))) {
            try {
              const error = statusError(completed);
              if (error) rejected = { page: completed, error };
            } catch (error) { failures.push({ resource: 'status', error }); }
          }
          const failure = decideCleanup(primary ?? rejected?.error, failures);
          if (failure) {
            if (primary || !rejected || failure.code === 'STORAGE_ERROR') {
              primary = failure;
              throw primary;
            }
            Object.defineProperty(rejected.page, receivedFailure, { value: failure });
          }
        }
      }
    } catch (error) {
      // A slow cancellation or unlock can outlive the transport deadline.
      // Classify setup failures here, but never reclassify a completed hop.
      if (rollingBack) {
        // Keep the cleanup report attached to the selected error. A caller
        // stop during rollback is still binding, unlike the transport clock.
        const stop = runSignal.aborted ? abortError(runSignal) : undefined;
        primary = decideOperationFailure(undefined, safeError(error), stop);
      }
      primary ??= this.failure(error, runSignal, deadline.signal, undefined, checkElapsed);
      throw primary;
    } finally {
      const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
      // The caller or backend can stop while the response is being released.
      checkAbort(runSignal);
    }
  }
  private transportError(error: unknown, connectingHttps: boolean): CollectorError {
    let message = '';
    let handshakeFailure = false;
    try {
      if (error instanceof CollectorError) return error;
      const detail = error instanceof Error ? error.message : undefined;
      if (typeof detail === 'string') message = detail;
      // Impit 0.14.10 can report a rejected handshake without the words
      // TLS or certificate. Only interpret these native variants on connect.
      handshakeFailure = connectingHttps && error instanceof Error && error.name === 'ConnectError' &&
        /\bkind:\s*InvalidData,\s*error:\s*(?:AlertReceived|InvalidMessage)\s*\(/.test(message);
    } catch { /* A diagnostic getter must not replace the transport failure. */ }
    return /timed?\s*out|timeout/i.test(message) ? new CollectorError('TIMEOUT', 'http', 'HTTP transport deadline reached.', true)
      : handshakeFailure || /certificate|tls|ssl/i.test(message) ? new CollectorError('TLS_ERROR', 'http', 'TLS certificate or handshake validation failed.')
      : new CollectorError('NETWORK_ERROR', 'http', 'HTTP transport failed.', true);
  }
  private failure(error: unknown, runSignal: AbortSignal, deadline: AbortSignal,
    proxyError?: CollectorError | null, checkElapsed?: () => void, connectingHttps = false): CollectorError {
    const caught = this.transportError(error, connectingHttps);
    // A native rejection can beat an overdue timer. An existing collector
    // or proxy decision (e.g. a byte limit on a timely chunk) is already final.
    if (caught !== error && !proxyError) checkElapsed?.();
    const observed = runSignal.aborted ? abortError(runSignal) : deadline.aborted ? abortError(deadline) : proxyError ?? undefined;
    return decideOperationFailure(undefined, caught, observed, [proxyError ?? undefined]);
  }
}
