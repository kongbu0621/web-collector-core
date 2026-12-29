import http from 'node:http';
import net, { type Socket } from 'node:net';
import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import type { LocalProxyHandler } from './request-gate.js';
import { checkedUrl, allowedMethod } from '../config/index.js';
import { ResourceScope, type CleanupFailure } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';

type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
const challengeHeader = 'x-collector-proxy-challenge';
export async function resolveTarget(url: URL, source: SourceConfig,
  resolve: Lookup = host => lookup(host, { all: true, verbatim: true })): Promise<string> {
  checkedUrl(url.href, source);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: Array<{ address: string; family: number }>;
  try { addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await resolve(host); }
  catch { throw new CollectorError('NETWORK_ERROR', 'dns', 'Target DNS resolution failed.', true); }
  if (!addresses.length) throw new CollectorError('NETWORK_ERROR', 'dns', 'Target DNS returned no addresses.', true);
  const allowed = source.allowed_private_addresses.map(address => ipaddr.process(address).toNormalizedString());
  for (const { address } of addresses) {
    const parsed = ipaddr.process(address);
    if (parsed.range() !== 'unicast' && !allowed.includes(parsed.toNormalizedString()))
      throw new CollectorError('POLICY_DENIED', 'scope', 'Target resolves to a non-public address without an exact configured exception.');
  }
  return addresses[0]!.address;
}

// A DNS error can arrive after Chromium has abandoned a connection. It
// cannot describe the page's remaining requests. A policy denial (including
// a disallowed DNS answer) still applies even if the client went away.
function abandonedLookup(destroyed: boolean, error: unknown): boolean {
  return destroyed && error instanceof CollectorError && error.code === 'NETWORK_ERROR' && error.stage === 'dns';
}

// Full Chromium also uses the authenticated proxy for background traffic
// (search preconnects, connectivity checks after a certificate error, ...).
// Only the native page gate can register a destination. CONNECT sees just
// the origin, so HTTPS paths and methods remain enforced at the native gate.
export class ChromiumPageRequests {
  private readonly approved = new Set<string>();
  add(method: string, url: URL): void {
    this.approved.add(url.protocol === 'https:' ? 'CONNECT ' + url.origin : method + ' ' + url.href);
  }
  owns(method: string, target: string): boolean {
    const tunnel = method === 'CONNECT';
    const url = URL.parse(tunnel ? 'https://' + target + '/' : target);
    return !!url && this.approved.has(method + ' ' + (tunnel ? url.origin : url.href));
  }
}

// The proxy outlives individual pages and HTTP exchanges. Retire their
// pending requests before allowing delayed DNS, timeout or body callbacks
// to affect another owner. Established tunnels belong to the proxy.
class Transfers {
  constructor(public requests?: ChromiumPageRequests) {}
  error: CollectorError | null = null;
  readonly pending = new Set<() => void>();
  private readonly failures: CleanupFailure[] = [];
  closed = false;
  // Abort listeners must not throw. Interrupt every pending request now
  // and report any failures when the owner joins this transfer.
  interrupt(): void {
    if (this.closed) return;
    this.closed = true;
    // Unbound pages have no request filter or HTTP response. A late client
    // must see the same closed transport as it did before the first bind.
    this.requests = undefined;
    for (const cancel of this.pending) {
      try { cancel(); }
      catch (error) { this.failures.push({ resource: 'request', error }); }
    }
    this.pending.clear();
  }
  close(): void {
    this.interrupt();
    if (this.failures.length) throw decideCleanup(undefined, this.failures.splice(0));
  }
}

// Impit's public API has no DNS pinning hook. This authenticated loopback-only
// proxy connects to the validated numeric address, closing the DNS rebinding gap.
// CONNECT forwards encrypted TLS unchanged: target certificate validation stays in Impit.
export class GuardProxy {
  private readonly sockets = new Map<Socket, () => void>();
  // A response label only, independent of the proxy credentials. Firefox
  // can expose this intermediate 407 as a main-document response.
  private readonly challengeId = randomBytes(16).toString('hex');
  isLocalChallenge(headers: Record<string, string>): boolean {
    return headers[challengeHeader] === this.challengeId;
  }
  private readonly password = randomBytes(32).toString('hex');
  private readonly authorization = 'Basic ' + Buffer.from('collector:' + this.password).toString('base64');
  private stopped = false;
  private readonly owner = new ResourceScope();
  private readonly callbacks = new ResourceScope();
  private readonly socketWork = new ResourceScope();
  private readonly initialization = new OperationGroup();
  private readonly startOnce = onceAsync(() => this.initialization.run(() => this.initialize()));
  private readonly finish = onceAsync(async () => {
    const failure = decideCleanup(undefined, await this.owner.close()); if (failure) throw failure;
  });
  private readonly server = http.createServer();
  private page = new Transfers();
  private readonly exchanges = new Map<string, Transfers>();
  get last_error(): CollectorError | null { return this.page.error; }
  set last_error(error: CollectorError | null) { this.page.error = error; }
  url = '';
  private remainingBytes = Infinity;
  beginByteBudget(bytes: number, requests?: ChromiumPageRequests): void {
    this.page.close();
    this.page = new Transfers(requests);
    this.remainingBytes = bytes;
  }
  endByteBudget(): void {
    this.page.close();
    this.remainingBytes = Infinity;
  }
  // CONNECT only identifies the origin. Let the backend choose another
  // transport if this one already has an exchange for that origin.
  openExchange(url: URL, signal: AbortSignal): { readonly error: CollectorError | null; close(): void } | undefined {
    const origin = url.origin;
    if (this.exchanges.has(origin)) return;
    this.page.close();
    const transfers = new Transfers();
    this.exchanges.set(origin, transfers);
    // Stop pending forwarding immediately, even if native cancellation is
    // slow. Keep the origin reserved until the response owner finishes.
    const interrupt = () => transfers.interrupt();
    if (signal.aborted) interrupt();
    else signal.addEventListener('abort', interrupt, { once: true });
    return {
      get error() { return transfers.error; },
      close: () => {
        signal.removeEventListener('abort', interrupt);
        if (this.exchanges.get(origin) !== transfers) return;
        this.exchanges.delete(origin);
        transfers.close();
      },
    };
  }
  private countBytes(socket: Socket, owner?: Transfers): void { socket.on('data', chunk => {
    if (owner?.closed) return;
    this.remainingBytes -= chunk.length;
    if (this.remainingBytes < 0) {
      this.last_error = new CollectorError('CONTENT_TOO_LARGE', 'transport', 'Browser transfer byte budget reached.');
      for (const active of this.sockets.keys()) active.destroy();
    }
  }); }
  constructor(private readonly source: SourceConfig, private readonly authorize?: (url: URL, headers: http.IncomingHttpHeaders) => Promise<void>, private readonly localHandler?: LocalProxyHandler) {
    this.owner.defer('stop', () => {
      this.stopped = true; this.initialization.stop();
      for (const wake of this.sockets.values()) wake();
    }, 0);
    this.owner.defer('initialization', () => this.initialization.drain(), 10);
    this.owner.defer('server', async () => {
      if (this.server.listening) await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    }, 20);
    this.owner.child('callbacks', this.callbacks, 30);
    this.owner.child('sockets', this.socketWork, 40);
    this.owner.defer('listeners', () => { this.server.removeAllListeners(); }, 50);
  }
  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new CollectorError('CANCELLED', 'transport', 'The transport guard is closing.'));
    return this.startOnce();
  }
  private async initialize(): Promise<void> {
    // Socket idle timeouts also occur after a successful response (keep-alive)
    // and on unused connections. They do not belong to the active page.
    // Only a request-owned deadline can classify a transport timeout.
    this.server.on('connection', socket => {
      this.track(socket);
      socket.setTimeout(this.source.limits.http_timeout_ms, () => socket.destroy());
    });
    this.server.on('clientError', (_error, socket) => socket.destroy());
    this.server.on('request', (req, res) => {
      if (this.stopped) { req.destroy(); res.destroy(); return; }
      this.callbacks.task('http-request', async () => {
      // The extension cannot inherit browser proxy credentials. Only exact, random
      // capability URLs terminate locally without 407 authentication; never forward them.
      if (this.localHandler?.accepts(req.url ?? '')) {
        try { await this.localHandler.handle(req,res); } catch { res.destroy(); }
        return;
      }
      if (this.localHandler?.localOnly) { res.writeHead(403).end(); return; }
      if (req.headers['proxy-authorization'] !== this.authorization) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="collector"', [challengeHeader]: this.challengeId }).end();
        return;
      }
      let owner = this.page;
      if (owner.requests && !owner.requests.owns(req.method ?? '', req.url ?? '')) { res.writeHead(403).end(); return; }
      const requestOwner = new ResourceScope();
      // Interrupt both ends now. The callback's finally still joins the
      // same release and reports any cleanup failure to the proxy owner.
      const cancel = () => {
        try { res.destroy(); }
        finally { void requestOwner.close(); }
      };
      try {
        const url = checkedUrl(req.url ?? '', this.source);
        owner = this.exchanges.get(url.origin) ?? this.page;
        if (owner.closed) { res.destroy(); return; }
        owner.pending.add(cancel);
        if (!allowedMethod(req.method ?? '', url, this.source)) throw new CollectorError('POLICY_DENIED', 'scope', 'Request method is outside the configured read-only scope.');
        if (url.protocol !== 'http:') throw new CollectorError('POLICY_DENIED', 'scope', 'HTTPS requires a CONNECT tunnel.');
        await this.authorize?.(url, req.headers);
        if (this.stopped || owner.closed || req.destroyed || res.destroyed) return;
        const address = await resolveTarget(url, this.source);
        if (this.stopped || owner.closed || req.destroyed || res.destroyed) return;
        const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
        delete headers['proxy-authorization']; delete headers['proxy-connection'];
        // URL.search loses an explicit empty query. Keep the exact path and
        // query of the checked HTTP URL, including a trailing "?".
        const upstream = http.request({ hostname: address, port: Number(url.port || 80), method: req.method,
          path: url.href.slice(url.origin.length), headers, agent: false }, response => {
          if (owner.closed || res.destroyed) { response.destroy(); return; }
          const status = response.statusCode ?? 502;
          res.writeHead(status, response.headers);
          // Node 24 flushHeaders() encodes the parsed header bytes as UTF-8.
          // An empty Latin-1 write sends the original bytes immediately, even
          // when a redirect or rate limit never sends its first body byte.
          // HEAD, 204 and 304 end at the headers and need no body write.
          if (req.method !== 'HEAD' && status !== 204 && status !== 304) res.write('', 'latin1');
          response.pipe(res);
          response.on('error', () => res.destroy());
        });
        const closed = new Promise<void>(resolve => upstream.once('close', () => resolve()));
        requestOwner.defer('upstream', async () => { upstream.destroy(); await closed; });
        upstream.on('socket', socket => { this.track(socket); this.countBytes(socket, owner); });
        upstream.on('error', () => {
          if (res.destroyed) return;
          if (res.headersSent) { res.destroy(); return; }
          // A local 502 completes the proxy protocol, but the origin sent no
          // status. Report this only to the owning HTTP exchange, never to a
          // browser page shared by many requests. Keep any earlier timeout.
          if (!owner.closed && this.exchanges.get(url.origin) === owner)
            owner.error ??= new CollectorError('NETWORK_ERROR', 'proxy', 'Upstream request failed before response headers.', true);
          res.writeHead(502).end();
        });
        res.on('close', () => upstream.destroy());
        upstream.setTimeout(this.source.limits.http_timeout_ms, () => {
          if (!owner.closed) owner.error = new CollectorError('TIMEOUT', 'transport', 'Transport deadline reached.', true);
          upstream.destroy();
        });
        let sent = 0;
        req.on('data', chunk => {
          sent += chunk.length;
          if (sent > 65536) {
            if (!owner.closed) owner.error = new CollectorError('BUDGET_EXCEEDED', 'transport', 'Request body exceeds 64 KiB.');
            req.destroy(); upstream.destroy();
          }
        });
        req.pipe(upstream); await closed;
      } catch (error) {
        if (owner.closed) { res.destroy(); return; }
        if (owner === this.page && abandonedLookup(res.destroyed, error)) return;
        owner.error = error instanceof CollectorError ? error : new CollectorError('NETWORK_ERROR', 'proxy', 'Local transport failed.', true);
        if (!res.destroyed) { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); }
      } finally {
        owner.pending.delete(cancel);
        const failure = decideCleanup(undefined, await requestOwner.close()); if (failure) throw failure;
      }
    }); });
    this.server.on('connect', (req, client, head) => {
      // Node hands CONNECT sockets to us without the HTTP parser's error
      // listener. A browser can disconnect even during a 407 or DNS lookup.
      client.on('error', () => client.destroy());
      if (this.stopped) { client.destroy(); return; }
      this.callbacks.task('connect', async () => {
      if (this.localHandler?.localOnly) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      if (req.headers['proxy-authorization'] !== this.authorization) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="collector"\r\n' +
          challengeHeader + ': ' + this.challengeId + '\r\n\r\n');
        return;
      }
      let owner = this.page;
      if (owner.requests && !owner.requests.owns('CONNECT', req.url ?? '')) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const cancel = () => client.destroy();
      try {
        const url = checkedUrl('https://' + req.url + '/', this.source);
        owner = this.exchanges.get(url.origin) ?? this.page;
        if (owner.closed) { client.destroy(); return; }
        owner.pending.add(cancel);
        const address = await resolveTarget(url, this.source);
        if (this.stopped || owner.closed || client.destroyed) { owner.pending.delete(cancel); return; }
        const upstream = net.connect({ host: address, port: Number(url.port || 443) });
        this.track(upstream);
        // A CONNECT tunnel may be idle across pages. Its socket lifetime cannot
        // be used as the request clock for another navigation.
        upstream.setTimeout(this.source.limits.http_timeout_ms, () => upstream.destroy());
        upstream.once('connect', () => {
          owner.pending.delete(cancel);
          if (this.stopped || owner.closed || client.destroyed) { upstream.destroy(); return; }
          // Established tunnels can be reused. Only the handshake belongs to
          // the opening page. Forwarded bytes count against the active page.
          this.countBytes(upstream);
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          client.pipe(upstream); upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
        upstream.on('close', () => { owner.pending.delete(cancel); client.destroy(); });
        client.on('close', () => upstream.destroy());
      } catch (error) {
        owner.pending.delete(cancel);
        if (owner.closed) { client.destroy(); return; }
        if (owner === this.page && abandonedLookup(client.destroyed, error)) return;
        owner.error = error instanceof CollectorError ? error : new CollectorError('NETWORK_ERROR', 'proxy', 'Local transport failed.', true);
        if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
    }); });
    await new Promise<void>((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); }); });
    if (this.stopped) throw new CollectorError('CANCELLED', 'transport', 'The transport guard closed during startup.');
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new CollectorError('CAPABILITY_UNAVAILABLE', 'transport', 'Cannot start the local transport guard.');
    this.url = `http://collector:${this.password}@127.0.0.1:${address.port}`;
  }
  private track(socket: Socket): void {
    if (socket.closed || this.sockets.has(socket)) return;
    this.socketWork.task('socket', async () => {
      // A race against one shared shutdown promise retains a reaction for
      // every past socket. Keep a wake-up only while this socket is live.
      const wake = new Promise<void>(resolve => this.sockets.set(socket, resolve));
      const closed = new Promise<void>(resolve => socket.once('close', () => {
        this.sockets.get(socket)?.();
        this.sockets.delete(socket);
        resolve();
      }));
      if (!this.stopped) await wake;
      if (!socket.closed) socket.destroy();
      await closed;
    });
  }
  close(): Promise<void> { return this.finish(); }
}
