import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { getPublicSuffix } from 'tough-cookie';
import { z } from 'zod';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { collectorIdentity } from '../contracts/client-identity.js';
import { ResourceScope, type CleanupReport } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';
import { onceAsync } from '../core/lifecycle.js';
import { camoufoxSession, acquireBrowser } from './browser-launch.js';
import { browserError } from './browser-errors.js';
import type { BrowserFiles } from './browser-files.js';
import type { BrowserRequestGate } from './request-gate.js';
import type { GuardProxy } from './guard-proxy.js';
import type { SessionStore } from '../storage/session-store.js';

// Playwright also accepts a filename and partial storage objects. Our writer
// only saves inline cookies and origins. Never interpret a damaged session as
// a path or silently replace the missing half with an empty collection.
const cookie = z.strictObject({
  name: z.string(), value: z.string(), domain: z.string().min(1), path: z.string().startsWith('/'),
  expires: z.union([z.literal(-1), z.number().min(0).max(253402300799)]).optional(),
  httpOnly: z.boolean().optional(), secure: z.boolean().optional(),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
  partitionKey: z.string().optional(), _crHasCrossSiteAncestor: z.boolean().optional(),
});
const storageItem = z.strictObject({ name: z.string(), value: z.string() });

function webOrigin(value: string) {
  const url = URL.parse(value);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value ? url : null;
}

// Chromium restores cookies through CDP, which canonicalizes the domain and
// path even when Set-Cookie stored the path literally. Widening a single
// scope is unsafe even if no second entry currently has the same identity.
function stableChromiumScope(domain: string, path: string): boolean {
  const scoped = domain.startsWith('.');
  const host = scoped ? domain.slice(1) : domain;
  const url = URL.parse('https://' + host);
  if (!url || host.startsWith('.') || host.includes('..') || url.hostname !== host) return false;
  // A leading dot only survives on a domain with a registrable part.
  if (scoped && !getPublicSuffix(host, { ignoreError: true })) return false;
  url.pathname = path;
  // CDP additionally escapes vertical bars and rejects a cookie delimiter.
  return url.pathname === path && !/[|;]/.test(path);
}

function stablePartition(key: string): boolean {
  // A Chromium partition is a schemeful site. Ports and subdomains are
  // discarded on restore. IPs and public suffixes use the host itself.
  const url = webOrigin(key);
  if (!url || url.port || url.hostname.startsWith('.') || url.hostname.includes('..')) return false;
  const host = url.hostname.replace(/\.$/, '');
  const site = getPublicSuffix(host, { ignoreError: true });
  return !site || site === host;
}

function browserStorage(session: SessionStore, source: SourceConfig, backend: BrowserFiles['backend']) {
  const { browser_state: state, config, prefs } = session.state;
  // Before the first navigation the HTTPS fixtures can seed only a config.
  const seed = backend === 'camoufox' && config !== undefined && prefs === undefined;
  if (state === undefined && (!session.restoredFromDisk || seed)) return undefined;
  return checkedBrowserStorage(state, source, backend);
}

// A captured snapshot must pass the same checks as a restored one before
// it can replace the last usable state, including on memory-only restarts.
export function checkedBrowserStorage(state: unknown, source: SourceConfig, backend: BrowserFiles['backend']) {
  const invalid = () => new CollectorError('STORAGE_ERROR', 'session', 'Invalid private browser storage.');
  if (!state || typeof state !== 'object' || Object.keys(state).length !== 2 ||
      !('cookies' in state) || !Array.isArray(state.cookies) ||
      !('origins' in state) || !Array.isArray(state.origins)) throw invalid();
  // Check one entry at a time so a large malformed array fails at the first error.
  const identities = new Set<string>();
  for (const item of state.cookies) {
    const parsed = cookie.safeParse(item);
    if (!parsed.success) throw invalid();
    const { name, domain, path, partitionKey, _crHasCrossSiteAncestor: ancestor } = parsed.data;
    if (backend === 'chromium' && !stableChromiumScope(domain, path)) throw invalid();
    // Playwright drops partition metadata on Firefox and ignores an empty
    // Chromium partition key. Neither may become an unpartitioned cookie.
    if (partitionKey === undefined) {
      if (ancestor !== undefined) throw invalid();
    } else if (backend !== 'chromium' || !parsed.data.secure || !stablePartition(partitionKey)) throw invalid();
    // Chromium defaults the ancestor bit to true for partitioned cookies.
    // A second value for the same identity would overwrite the first one.
    const identity = JSON.stringify([name, domain, path, partitionKey, ancestor ?? true]);
    if (identities.has(identity)) throw invalid();
    identities.add(identity);
  }
  const hosts = new Set([...source.allowed_hosts, ...source.resource_hosts]);
  const origins = new Set<string>();
  for (const site of state.origins) {
    if (!site || typeof site !== 'object' || Object.keys(site).length !== 2 ||
        typeof site.origin !== 'string' || !Array.isArray(site.localStorage)) throw invalid();
    const url = webOrigin(site.origin);
    if (!url || !hosts.has(url.hostname) || origins.has(site.origin)) throw invalid();
    origins.add(site.origin);
    const names = new Set<string>();
    for (const item of site.localStorage) {
      if (!storageItem.safeParse(item).success || names.has(item.name)) throw invalid();
      names.add(item.name);
    }
  }
  return state as Exclude<BrowserContextOptions['storageState'], string | undefined>;
}

// Discover this launch's native agent without a destination, session state
// or network access. Finish releasing the probe before restoring any origins.
export async function identifiedUserAgent(browser: Browser, signal: AbortSignal): Promise<string> {
  checkAbort(signal);
  const probe = new ResourceScope();
  let primary: CollectorError | undefined, agent = '';
  try {
    const context = await probe.acquire('identity-probe', () => browser.newContext({
      offline: true, serviceWorkers: 'block',
    }), value => value.close());
    checkAbort(signal);
    const page = await context.newPage();
    checkAbort(signal);
    if (page.url() !== 'about:blank') throw new Error('Expected a blank identity probe.');
    agent = await page.evaluate(() => navigator.userAgent);
    if (typeof agent !== 'string' || !agent.trim() || /[^\x20-\x7e]/.test(agent))
      throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Native browser identification unavailable.');
  } catch (error) {
    primary = browserError(error, isConnected(browser));
  }
  const failures = await probe.close();
  const failure = decideCleanup(signal.aborted ? abortError(signal) : primary, failures);
  if (failure) throw failure;
  return agent + ' ' + collectorIdentity;
}

// A context can be closing before its close event reaches the listener.
function isConnected(browser?: Browser, context?: BrowserContext): boolean {
  // Unknown connection state rules out reuse. A failing status read must
  // also leave the original exception intact while rolling back startup.
  try { return !!browser?.isConnected() && !context?.isClosed(); }
  catch { return false; }
}

/** A single browser generation. A new generation is created after a crash or
 * page interruption, only after the old generation's releases have completed.
 * Session state is borrowed across generations; its open lock is owned here. */
export class BrowserResources {
  readonly processes = new ResourceScope();
  private readonly contexts = new ResourceScope();
  private readonly stopped = new AbortController();
  private readonly interruption = new ResourceScope();
  private readonly callbacks = new ResourceScope();
  private readonly owner = new ResourceScope();
  private readonly claimedPages = new WeakSet<Page>();
  private openingPages?: Set<Page>;
  browser?: Browser;
  context?: BrowserContext;
  version: string | null = null;
  started = false;
  private ready = false;
  private readonly launchOnce: () => Promise<void>;

  constructor(private readonly source: SourceConfig, private readonly files: BrowserFiles,
    readonly gate: BrowserRequestGate, readonly proxy: GuardProxy,
    readonly session: SessionStore, private readonly dataDir: string) {
    // Closing the process unblocks pending context/CDP acquisition and protocol
    // calls. Joining a binding first can wait on that same process indefinitely.
    this.interruption.child('processes', this.processes, 0);
    this.interruption.defer('binding', () => this.gate.unbind(), 10);
    this.interruption.child('contexts', this.contexts, 20);
    this.owner.child('interrupt', this.interruption, 0);
    this.owner.child('callbacks', this.callbacks, 10);
    this.owner.own('proxy', this.proxy, proxy => proxy.close(), 20);
    this.owner.own('gate', this.gate, gate => gate.close(), 30);
    this.owner.own('session', this.session, session => session.close(), 40);
    // start() supplies the signal before this once-only function is invoked.
    this.launchOnce = onceAsync(() => this.initialize(this.startSignal!));
  }
  private startSignal?: AbortSignal;
  get usable(): boolean {
    if (this.ready && !isConnected(this.browser, this.context)) this.ready = false;
    return this.ready;
  }

  // Only one fetch can open a page. Context events can precede the newPage()
  // reply, and an older popup may still be closing. Match by identity once the
  // reply arrives. If creation fails, every observed page needs cleanup.
  async newPage(): Promise<Page> {
    const candidates = this.openingPages = new Set<Page>();
    try {
      const page = await this.context!.newPage();
      this.claimedPages.add(page);
      return page;
    } finally {
      this.openingPages = undefined;
      for (const page of candidates) this.observePage(page);
    }
  }
  private observePage(page: Page): void {
    if (this.claimedPages.has(page)) return;
    if (this.openingPages) {
      this.openingPages.add(page);
      return;
    }
    this.claimedPages.add(page);
    this.callbacks.task('extra-page', () => page.close());
  }

  start(signal: AbortSignal): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.reject(abortError(this.stopped.signal));
    if (!this.started) { this.started = true; this.startSignal = AbortSignal.any([signal, this.stopped.signal]); }
    return this.launchOnce();
  }
  private async initialize(signal: AbortSignal): Promise<void> {
    let primary: unknown;
    let contextClosed = false;
    const connected = () => isConnected(this.browser, this.context) && !contextClosed;
    const checkConnection = () => {
      if (!connected())
        throw new CollectorError('BROWSER_CRASH', 'browser', 'Browser or context unavailable during startup.');
      checkAbort(signal);
    };
    try {
      checkAbort(signal);
      await this.gate.prepare(); checkAbort(signal);
      // In-memory state belongs to the backend across restarts. Only a
      // persistent session needs to reacquire its lock and reload from disk.
      if (this.source.session_ref) {
        await this.session.open(this.dataDir, this.source, this.files.backend, this.files.version); checkAbort(signal);
      }
      const saved = this.files.backend === 'camoufox'
        ? camoufoxSession(this.session.state, this.files, this.source.browser.headless) : undefined;
      const storageState = browserStorage(this.session, this.source, this.files.backend);
      await this.proxy.start(); checkAbort(signal);
      const url = new URL(this.proxy.url);
      const launched = await acquireBrowser(this.processes, 20, this.files, this.source.browser.headless, signal,
        { server: url.origin, username: url.username, password: url.password },
        saved, this.gate.addonDirectory);
      this.browser = launched.browser; this.version = this.browser.version(); checkAbort(signal);
      checkConnection();
      const userAgent = this.source.identify_collector ? await identifiedUserAgent(this.browser, signal) : undefined;
      checkAbort(signal);
      checkConnection();
      const restoration = new AbortController();
      await this.gate.attach(this.browser, storageState?.origins?.length ? {
        origins: storageState.origins.map(site => site.origin),
        signal: AbortSignal.any([signal, restoration.signal, this.stopped.signal]),
      } : undefined);
      checkAbort(signal);
      checkConnection();
      if (this.files.backend === 'camoufox') { this.session.state.config = launched.config; this.session.state.prefs = launched.prefs; }
      try {
        this.context = await this.contexts.acquire('context', () => this.browser!.newContext({
          ...(userAgent ? { userAgent } : {}),
          serviceWorkers: 'block', acceptDownloads: false, ignoreHTTPSErrors: false,
          viewport: this.files.backend === 'camoufox' ? null : { width: 1280, height: 720 },
          storageState,
        }), context => context.close(), 10);
      } finally { restoration.abort(); }
      checkAbort(signal);
      const context = this.context;
      checkConnection();
      let acceptingPages = true;
      const onPage = (page: Page) => { if (acceptingPages) this.observePage(page); };
      const closed = () => { contextClosed = true; this.ready = false; };
      this.contexts.defer('page-listener', () => {
        acceptingPages = false;
        context.off('page', onPage);
      }, 30);
      context.on('page', onPage);
      checkAbort(signal);
      this.contexts.defer('close-listener', () => { context.off('close', closed); }, 30);
      context.on('close', closed);
      checkAbort(signal);
      for (const page of context.pages?.() ?? []) this.observePage(page);
      checkAbort(signal);
      checkConnection();
      await context.routeWebSocket('**/*', socket => socket.close()); checkAbort(signal);
      checkConnection();
      this.ready = true;
      return;
    } catch (error) {
      primary = decideOperationFailure(undefined, browserError(error, connected()), signal.aborted ? abortError(signal) : undefined);
    }
    throw decideCleanup(primary, await this.close())!;
  }
  private stop(): void {
    this.ready = false; this.stopped.abort(new CollectorError('CANCELLED', 'browser', 'The browser generation is closing.'));
  }
  interrupt(): Promise<CleanupReport> { this.stop(); return this.interruption.close(); }
  // The backend joins its fetch/start operation before final generation release.
  close(): Promise<CleanupReport> { this.stop(); return this.owner.close(); }
}
