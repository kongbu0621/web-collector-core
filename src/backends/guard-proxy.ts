import http from 'node:http';
import net, { type Socket } from 'node:net';
import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { checkedUrl } from '../config/index.js';

type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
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

// Impit's public API has no DNS pinning hook. This authenticated loopback-only
// proxy connects to the validated numeric address, closing the DNS rebinding gap.
// CONNECT forwards encrypted TLS unchanged: target certificate validation stays in Impit.
export class GuardProxy {
  private readonly sockets = new Set<Socket>();
  private readonly password = randomBytes(32).toString('hex');
  private readonly authorization = 'Basic ' + Buffer.from('collector:' + this.password).toString('base64');
  private stopped = false;
  private readonly server = http.createServer();
  last_error: CollectorError | null = null;
  url = '';
  constructor(private readonly source: SourceConfig) {}
  async start(): Promise<void> {
    this.server.on('connection', socket => { this.track(socket); socket.setTimeout(this.source.limits.http_timeout_ms, () => socket.destroy()); });
    this.server.on('clientError', (_error, socket) => socket.destroy());
    this.server.on('request', (req, res) => { void (async () => {
      if (req.headers['proxy-authorization'] !== this.authorization) { res.writeHead(407).end(); return; }
      try {
        if (!['GET', 'HEAD'].includes(req.method ?? '')) throw new CollectorError('POLICY_DENIED', 'scope', 'Only read-only GET/HEAD requests are enabled.');
        const url = checkedUrl(req.url ?? '', this.source);
        if (url.protocol !== 'http:') throw new CollectorError('POLICY_DENIED', 'scope', 'HTTPS requires a CONNECT tunnel.');
        const address = await resolveTarget(url, this.source);
        if (this.stopped || req.destroyed) return;
        const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
        delete headers['proxy-authorization']; delete headers['proxy-connection'];
        const upstream = http.request({ hostname: address, port: Number(url.port || 80), method: req.method,
          path: url.pathname + url.search, headers, agent: false }, response => {
          res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res);
          response.on('error', () => res.destroy());
        });
        upstream.on('socket', socket => this.track(socket));
        upstream.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
        res.on('close', () => upstream.destroy());
        upstream.setTimeout(this.source.limits.http_timeout_ms, () => upstream.destroy());
        upstream.end();
      } catch (error) {
        this.last_error = error instanceof CollectorError ? error : new CollectorError('NETWORK_ERROR', 'proxy', 'Local transport failed.', true);
        res.writeHead(502).end();
      }
    })(); });
    this.server.on('connect', (req, client, head) => { void (async () => {
      if (req.headers['proxy-authorization'] !== this.authorization) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
      try {
        const url = checkedUrl('https://' + req.url + '/', this.source);
        const address = await resolveTarget(url, this.source);
        if (this.stopped || client.destroyed) return;
        const upstream = net.connect({ host: address, port: Number(url.port || 443) });
        this.track(upstream);
        upstream.setTimeout(this.source.limits.http_timeout_ms, () => upstream.destroy());
        upstream.once('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          client.pipe(upstream); upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
        upstream.on('close', () => client.destroy());
        client.on('error', () => upstream.destroy()); client.on('close', () => upstream.destroy());
      } catch (error) {
        this.last_error = error instanceof CollectorError ? error : new CollectorError('NETWORK_ERROR', 'proxy', 'Local transport failed.', true);
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
    })(); });
    await new Promise<void>((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); }); });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new CollectorError('CAPABILITY_UNAVAILABLE', 'transport', 'Cannot start the local transport guard.');
    this.url = `http://collector:${this.password}@127.0.0.1:${address.port}`;
  }
  private track(socket: Socket): void { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)); }
  async close(): Promise<void> {
    this.stopped = true;
    for (const socket of this.sockets) socket.destroy();
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}
