import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import type { SourceConfig } from '../contracts/schemas.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { ResourceScope, type CleanupReport } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';
import { onceAsync } from '../core/lifecycle.js';
import { camoufoxSession, launchBrowser } from './browser-launch.js';
import { browserError } from './browser-errors.js';
import type { BrowserFiles } from './browser-files.js';
import type { BrowserRequestGate } from './request-gate.js';
import type { GuardProxy } from './guard-proxy.js';
import type { SessionStore } from '../storage/session-store.js';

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
      const saved = this.files.backend === 'camoufox' ? camoufoxSession(this.session.state) : undefined;
      await this.proxy.start(); checkAbort(signal);
      const url = new URL(this.proxy.url);
      const launched = await this.processes.acquire('browser', () => launchBrowser(this.files, this.source.browser.headless, signal,
        { server: url.origin, username: url.username, password: url.password },
        saved, this.gate.addonDirectory),
      launched => launched.browser.close(), 20);
      this.browser = launched.browser; this.version = this.browser.version(); checkAbort(signal);
      checkConnection();
      await this.gate.attach(this.browser); checkAbort(signal);
      checkConnection();
      if (this.files.backend === 'camoufox') { this.session.state.config = launched.config; this.session.state.prefs = launched.prefs; }
      this.context = await this.contexts.acquire('context', () => this.browser!.newContext({
        serviceWorkers: 'block', acceptDownloads: false, ignoreHTTPSErrors: false,
        viewport: this.files.backend === 'camoufox' ? null : { width: 1280, height: 720 },
        storageState: this.session.state.browser_state as BrowserContextOptions['storageState'],
      }), context => context.close(), 10);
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
