import { canonicalJson } from '../contracts/hash.js';
import { rejectReflection } from '../config/credentials.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { CookieJar } from 'tough-cookie';
import robotsParser from 'robots-parser';
import { load } from 'cheerio';
import { Impit } from 'impit';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { checkedUrl } from '../config/index.js';
import { GuardProxy } from './guard-proxy.js';
import { HttpExchange } from './http-exchange.js';
import { ResourceScope } from '../core/resource-scope.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';

export interface PaceState { interval?(origin: string): number; get(origin: string): number; set(origin: string, value: number): void }
export interface HttpPage { screenshot?: Buffer; url: string; status: number; media_type: string; text: string; retry_after: string | null }
export function retryAfter(value: string | null): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  const date = Date.parse(value); return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}
export function isChallenge(text: string, media: string): boolean {
  if (!media.includes('html')) return false;
  // Inspect rendered elements, not strings inside scripts/articles describing a challenge.
  const $ = load(text);
  return /^(just a moment|verify you are human|attention required)/i.test($('title').text().trim()) ||
    $('#challenge-form, #cf-challenge-running, #cf-challenge-stage, .cf-browser-verification').length > 0;
}
export function statusError(page: HttpPage): CollectorError | null {
  if (page.status === 429) return new CollectorError('RATE_LIMITED', 'http', 'Source rate limit reached.', true, retryAfter(page.retry_after));
  if (page.status === 401) return new CollectorError('AUTH_REQUIRED', 'http', 'Source requires a valid authenticated session.');
  if (isChallenge(page.text, page.media_type)) return new CollectorError('BLOCKED', 'validation', 'A challenge page was detected; no content was accepted.');
  if (page.status === 403) return new CollectorError('POLICY_DENIED', 'http', 'Source denied access; the reason is not established.');
  if (page.status < 200 || page.status >= 300) return new CollectorError('HTTP_ERROR', 'http', 'Source returned an unsuccessful HTTP status.', page.status >= 500);
  return null;
}

export class ImpitBackend {
  private client?: Impit;
  private readonly proxy: GuardProxy;
  private readonly robots = new Map<string, ReturnType<typeof robotsParser>>();
  private readonly lastRequest = new Map<string, number>();
  network_requests = 0;
  private readonly owner = new ResourceScope();
  private readonly operations = new OperationGroup();
  private readonly stopped = new AbortController();
  private readonly startOnce = onceAsync(() => this.operations.run(async () => {
    await this.proxy.start(); checkAbort(this.stopped.signal);
    this.client = new Impit({ browser: this.source.http.browser, proxyUrl: this.proxy.url,
      http3: false, followRedirects: false, ignoreTlsErrors: false, vanillaFallback: false });
  }));
  private readonly finish = onceAsync(async () => {
    const failure = decideCleanup(undefined, await this.owner.close()); if (failure) throw failure;
  });
  constructor(private readonly source: SourceConfig, readonly cookieJar = new CookieJar(), private readonly onRequest: () => void = () => {}, private readonly paceState?: PaceState, private readonly credential?: string) {
    this.proxy = new GuardProxy(source);
    this.owner.defer('stop', () => { this.operations.stop(); this.stopped.abort(new CollectorError('CANCELLED', 'http', 'The HTTP backend is closing.')); }, 0);
    this.owner.own('proxy', this.proxy, proxy => proxy.close(), 10);
    this.owner.defer('operations', () => this.operations.drain(), 20);
    // Impit has no public close/dispose API. Drop our reference after operations
    // finish; do not claim deterministic native client pool destruction.
    this.owner.defer('client-reference', () => { this.client = undefined; }, 30);
  }
  start(): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.reject(abortError(this.stopped.signal));
    return this.startOnce();
  }
  close(): Promise<void> { return this.finish(); }
  pace(url: URL, signal: AbortSignal, observedRedirectAt = 0): Promise<void> {
    return this.operations.run(() => this.waitForPace(url, AbortSignal.any([signal, this.stopped.signal]), observedRedirectAt));
  }
  private async waitForPace(url: URL, signal: AbortSignal, observedRedirectAt: number): Promise<void> {
    const delay = Math.max(this.source.limits.min_interval_ms, this.paceState?.interval?.(url.origin) ?? 0,
      (this.robots.get(url.origin)?.getCrawlDelay('web-collector-core') ?? 0) * 1000);
    const due = () => Math.max(this.paceState?.get(url.origin) ?? this.lastRequest.get(url.origin) ?? 0, observedRedirectAt) + delay;
    while (due() > Date.now()) {
      // Node clamps an overflowing timer to 1 ms. Chunk long source delays
      // without shortening them, and keep the caller's deadline/cancel active.
      try { await sleep(Math.min(due() - Date.now(), 2147483647), undefined, { signal }); } catch { throw abortError(signal); }
    }
    checkAbort(signal); this.lastRequest.set(url.origin, Date.now()); this.paceState?.set(url.origin, Date.now());
  }
  ensureRobots(url: URL, signal: AbortSignal): Promise<void> {
    return this.operations.run(() => this.checkRobots(url, AbortSignal.any([signal, this.stopped.signal])));
  }
  private async checkRobots(url: URL, signal: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (!this.source.respect_robots_txt) return;
    if (!this.robots.has(url.origin)) {
      const robotsUrl = new URL('/robots.txt', url.origin).href;
      const response = await this.fetch(robotsUrl, signal, false, Math.min(this.source.limits.max_response_bytes, 524288));
      if (response.status !== 404 && response.status !== 410) {
        const error = statusError(response);
        if (error) throw error;
        if (response.media_type.includes('html')) throw new CollectorError('POLICY_DENIED', 'robots', 'robots.txt returned HTML instead of a robots policy.');
      }
      this.robots.set(url.origin, robotsParser(robotsUrl, response.status === 404 || response.status === 410 ? '' : response.text));
    }
    if (this.robots.get(url.origin)!.isAllowed(url.href, 'web-collector-core') === false)
      throw new CollectorError('POLICY_DENIED', 'robots', 'robots.txt disallows this target.');
  }
  fetch(input: string, runSignal: AbortSignal, checkRobots = true, byteLimit = this.source.limits.max_response_bytes): Promise<HttpPage> {
    return this.operations.run(() => this.fetchPage(input, AbortSignal.any([runSignal, this.stopped.signal]), checkRobots, byteLimit));
  }
  private async fetchPage(input: string, runSignal: AbortSignal, checkRobots: boolean, byteLimit: number): Promise<HttpPage> {
    const owner = new ResourceScope(), deadline = new AbortController();
    const timeout = setTimeout(() => deadline.abort(new CollectorError('TIMEOUT', 'http', 'HTTP request exceeded its deadline.', true)), this.source.limits.http_timeout_ms);
    owner.defer('deadline', () => clearTimeout(timeout));
    const signal = AbortSignal.any([runSignal, deadline.signal]);
    let primary: CollectorError | undefined;
    try {
      let url = checkedUrl(input, this.source);
      // Internal robots fetches always use anonymous GET, including redirects.
      const spec = checkRobots ? this.source.http_request : undefined;
      const method = spec?.method ?? 'GET', credential = checkRobots ? this.credential : undefined;
      if (spec?.method === 'POST' && spec.endpoint !== url.href)
        throw new CollectorError('POLICY_DENIED', 'http', 'POST endpoint is outside the declared scope.');
      for (let redirects = 0; ; redirects++) {
        checkAbort(signal);
        if (checkRobots) await this.ensureRobots(url, signal);
        await this.pace(url, signal);
        this.proxy.last_error = null;
        this.onRequest(); this.network_requests++;
        const cookie = checkRobots && !credential ? await this.cookieJar.getCookieString(url.href) : '';
        const headers: Record<string, string> = {};
        if (cookie) headers.cookie = cookie;
        if (credential) headers.authorization = 'Bearer ' + credential;
        if (spec?.method === 'POST') headers['content-type'] = 'application/json';
        checkAbort(signal);
        const exchange = new HttpExchange(signal); let hopFailure: CollectorError | undefined;
        try {
          const response = await exchange.receive(signal => this.client!.fetch(url.href, { method, redirect: 'manual', signal, headers,
            ...(spec?.method === 'POST' ? { body: canonicalJson(spec.json) } : {}),
            timeout: this.source.limits.http_timeout_ms }));
          checkAbort(signal);
          if (this.proxy.last_error) throw this.proxy.last_error;
          // A response proves dispatch completed; keep later arrivals conservatively
          // spaced even when journal fsync delayed the previous request.
          this.lastRequest.set(url.origin, Date.now()); this.paceState?.set(url.origin, Date.now());
          if (!credential) for (const value of response.headers.getSetCookie()) await this.cookieJar.setCookie(value, url.href, { ignoreError: true });
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            if (credential || method === 'POST')
              throw new CollectorError('POLICY_DENIED', 'http', 'Credentialed and POST requests cannot redirect.');
            if (redirects >= this.source.limits.max_redirects) throw new CollectorError('REDIRECT_LIMIT', 'http', 'Redirect limit reached.');
            const location = response.headers.get('location');
            if (!location) throw new CollectorError('CONTENT_INVALID', 'http', 'Redirect has no Location header.');
            let next: URL;
            try { next = new URL(location, url); } catch { throw new CollectorError('CONTENT_INVALID', 'http', 'Redirect has an invalid Location.'); }
            url = checkedUrl(next.href, this.source); continue;
          }
          const chunks = await exchange.read(response, byteLimit);
          const contentType = response.headers.get('content-type') ?? '';
          if (method === 'HEAD') {
            const metadata = { status: response.status, content_type: contentType || null,
              content_length: response.headers.get('content-length'), last_modified: response.headers.get('last-modified') };
            rejectReflection(metadata, credential);
            return { url: url.href, status: response.status, media_type: 'application/json',
              text: JSON.stringify(metadata), retry_after: response.headers.get('retry-after') };
          }
          const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1] ?? 'utf-8';
          let text: string;
          try { text = new TextDecoder(charset, { fatal: true }).decode(Buffer.concat(chunks)); }
          catch { throw new CollectorError('PARSE_ERROR', 'decode', 'Response encoding is unsupported or malformed.'); }
          rejectReflection(text, credential);
          return { url: url.href, status: response.status, media_type: contentType.split(';')[0]!.trim().toLowerCase(), text,
            retry_after: response.headers.get('retry-after') };
        } catch (error) {
          hopFailure = this.failure(error, runSignal, deadline.signal); throw hopFailure;
        } finally {
          const failure = decideCleanup(hopFailure, await exchange.close()); if (failure) throw failure;
        }
      }
    } catch (error) {
      primary = this.failure(error, runSignal, deadline.signal); throw primary;
    } finally {
      const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
    }
  }
  private failure(error: unknown, runSignal: AbortSignal, deadline: AbortSignal): CollectorError {
    const message = error instanceof Error ? error.message : '';
    const caught = error instanceof CollectorError ? error
      : /timed?\s*out|timeout/i.test(message) ? new CollectorError('TIMEOUT', 'http', 'HTTP transport deadline reached.', true)
      : /certificate|tls|ssl/i.test(message) ? new CollectorError('TLS_ERROR', 'http', 'TLS certificate or handshake validation failed.')
      : new CollectorError('NETWORK_ERROR', 'http', 'HTTP transport failed.', true);
    const observed = runSignal.aborted ? abortError(runSignal) : deadline.aborted ? abortError(deadline) : this.proxy.last_error ?? undefined;
    return decideOperationFailure(undefined, caught, observed, [this.proxy.last_error ?? undefined]);
  }
}
