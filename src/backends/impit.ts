import { setTimeout as sleep } from 'node:timers/promises';
import { CookieJar } from 'tough-cookie';
import robotsParser from 'robots-parser';
import { load } from 'cheerio';
import { Impit } from 'impit';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { checkedUrl } from '../config/index.js';
import { GuardProxy } from './guard-proxy.js';

export interface PaceState { get(origin: string): number; set(origin: string, value: number): void }
export interface HttpPage { url: string; status: number; media_type: string; text: string; retry_after: string | null }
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
  constructor(private readonly source: SourceConfig, readonly cookieJar = new CookieJar(), private readonly onRequest: () => void = () => {}, private readonly paceState?: PaceState) { this.proxy = new GuardProxy(source); }
  async start(): Promise<void> {
    await this.proxy.start();
    this.client = new Impit({ browser: this.source.http.browser, proxyUrl: this.proxy.url,
      http3: false, followRedirects: false, ignoreTlsErrors: false, vanillaFallback: false });
  }
  async close(): Promise<void> { await this.proxy.close(); }
  async pace(url: URL, signal: AbortSignal, observedRedirectAt = 0): Promise<void> {
    const delay = Math.max(this.source.limits.min_interval_ms,
      (this.robots.get(url.origin)?.getCrawlDelay('web-collector-core') ?? 0) * 1000);
    const due = Math.max(this.paceState?.get(url.origin) ?? this.lastRequest.get(url.origin) ?? 0, observedRedirectAt) + delay;
    while (due > Date.now()) {
      // Node clamps an overflowing timer to 1 ms. Chunk long source delays
      // without shortening them, and keep the caller's deadline/cancel active.
      try { await sleep(Math.min(due - Date.now(), 2147483647), undefined, { signal }); } catch { throw abortError(signal); }
    }
    checkAbort(signal); this.lastRequest.set(url.origin, Date.now()); this.paceState?.set(url.origin, Date.now());
  }
  async ensureRobots(url: URL, signal: AbortSignal): Promise<void> {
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
  async fetch(input: string, runSignal: AbortSignal, checkRobots = true, byteLimit = this.source.limits.max_response_bytes): Promise<HttpPage> {
    const deadline = AbortSignal.timeout(this.source.limits.http_timeout_ms);
    const signal = AbortSignal.any([runSignal, deadline]);
    let url = checkedUrl(input, this.source);
    try {
      for (let redirects = 0; ; redirects++) {
        checkAbort(signal);
        if (checkRobots) await this.ensureRobots(url, signal);
        await this.pace(url, signal);
        this.proxy.last_error = null;
        this.onRequest(); this.network_requests++;
        const cookie = await this.cookieJar.getCookieString(url.href);
        const response = await this.client!.fetch(url.href, { method: 'GET', redirect: 'manual', signal, headers: cookie ? { cookie } : {},
          timeout: this.source.limits.http_timeout_ms });
        if (this.proxy.last_error) throw this.proxy.last_error;
        // A response proves dispatch completed; keep later arrivals conservatively
        // spaced even when journal fsync delayed the previous request.
        this.lastRequest.set(url.origin, Date.now()); this.paceState?.set(url.origin, Date.now());
        for (const value of response.headers.getSetCookie()) await this.cookieJar.setCookie(value, url.href, { ignoreError: true });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body.cancel();
          if (redirects >= this.source.limits.max_redirects) throw new CollectorError('REDIRECT_LIMIT', 'http', 'Redirect limit reached.');
          const location = response.headers.get('location');
          if (!location) throw new CollectorError('CONTENT_INVALID', 'http', 'Redirect has no Location header.');
          let next: URL;
          try { next = new URL(location, url); } catch { throw new CollectorError('CONTENT_INVALID', 'http', 'Redirect has an invalid Location.'); }
          url = checkedUrl(next.href, this.source); continue;
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = []; let size = 0;
        try {
          while (true) {
            checkAbort(signal);
            const chunk = await reader.read(); if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > byteLimit) throw new CollectorError('CONTENT_TOO_LARGE', 'http', 'Decoded response exceeds the configured byte limit.');
            chunks.push(chunk.value);
          }
        } catch (error) { await reader.cancel().catch(() => {}); throw error; }
        finally { reader.releaseLock(); }
        const contentType = response.headers.get('content-type') ?? '';
        const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1] ?? 'utf-8';
        let text: string;
        try { text = new TextDecoder(charset, { fatal: true }).decode(Buffer.concat(chunks)); }
        catch { throw new CollectorError('PARSE_ERROR', 'decode', 'Response encoding is unsupported or malformed.'); }
        return { url: url.href, status: response.status, media_type: contentType.split(';')[0]!.trim().toLowerCase(), text,
          retry_after: response.headers.get('retry-after') };
      }
    } catch (error) {
      if (runSignal.aborted) throw abortError(runSignal);
      if (deadline.aborted) throw new CollectorError('TIMEOUT', 'http', 'HTTP request exceeded its deadline.', true);
      if (this.proxy.last_error) throw this.proxy.last_error;
      if (error instanceof CollectorError) throw error;
      const message = error instanceof Error ? error.message : '';
      if (/timed?\s*out|timeout/i.test(message)) throw new CollectorError('TIMEOUT', 'http', 'HTTP transport deadline reached.', true);
      if (/certificate|tls|ssl/i.test(message)) throw new CollectorError('TLS_ERROR', 'http', 'TLS certificate or handshake validation failed.');
      throw new CollectorError('NETWORK_ERROR', 'http', 'HTTP transport failed.', true);
    }
  }
}
