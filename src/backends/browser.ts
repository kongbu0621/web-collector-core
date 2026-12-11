import type { Browser, BrowserContext, BrowserContextOptions, Page, Download, Dialog } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SourceConfig } from '../contracts/schemas.js';
import { checkedUrl, allowedMethod } from '../config/index.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { BrowserRequestGate, type BrowserDispatch } from './request-gate.js';
import { GuardProxy } from './guard-proxy.js';
import { ImpitBackend, isChallenge, statusError, type HttpPage } from './impit.js';
import { launchBrowser } from './browser-launch.js';
import type { BrowserFiles } from './browser-files.js';
import { SessionStore } from '../storage/session-store.js';
import { finalize } from '../core/finalize.js';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';

export class BrowserBackend {
  private browser?: Browser;
  private context?: BrowserContext;
  private proxy: GuardProxy;
  private gate: BrowserRequestGate;
  private authorizeRequest?: (request:BrowserDispatch)=>Promise<void>;
  private guardFailure?: (error:CollectorError)=>void;
  private readonly session = new SessionStore();
  private readonly scope: SourceConfig;
  private requestSignal?: AbortSignal;
  private dispatchChain: Promise<void> = Promise.resolve();
  network_requests = 0;
  running_version: string | null = null;
  last_page: { url: string | null; status: number | null } = { url: null, status: null };
  constructor(private readonly source: SourceConfig, private readonly files: BrowserFiles,
    private readonly policy: ImpitBackend, private readonly dataDir: string, private readonly onRequest: () => void = () => {}) {
    this.scope = { ...source, allowed_hosts: [...new Set([...source.allowed_hosts, ...source.resource_hosts])] };
    this.gate=this.createGate(); this.proxy = this.createProxy();
  }
  private createGate():BrowserRequestGate {
    return new BrowserRequestGate(this.files.backend, async request=>{
      if(!this.authorizeRequest)throw new CollectorError('POLICY_DENIED','browser_guard','No active page owns this request.');
      await this.authorizeRequest(request);
    },error=>this.guardFailure?.(error));
  }
  private createProxy(): GuardProxy {
    return new GuardProxy(this.scope, async (url, headers) => {
      const work = this.dispatchChain.then(async () => {
        const signal = this.requestSignal; if (!signal) throw new CollectorError('POLICY_DENIED', 'scope', 'No active page owns this request.');
        checkAbort(signal);
        // No fetch metadata: conservatively use the narrower document scope.
        const resource = headers['sec-fetch-dest'];
        checkedUrl(url.href, resource && !['document', 'iframe', 'frame'].includes(String(resource)) ? this.scope : this.source);
        await this.policy.ensureRobots(url, signal); await this.policy.pace(url, signal);
      });
      this.dispatchChain = work.catch(() => {}); await work;
    },this.gate);
  }
  private async start(signal: AbortSignal): Promise<void> {
    if (this.browser?.isConnected()) return;
    await this.browser?.close().catch(() => {});
    this.browser = undefined; this.context = undefined;
    await this.proxy.close(); await this.gate.close(); await this.session.close(); this.gate=this.createGate(); this.proxy = this.createProxy();
    await this.gate.prepare();
    await this.session.open(this.dataDir, this.source, this.files.backend, this.files.version);
    await this.proxy.start();
    const u = new URL(this.proxy.url);
    const launched = await launchBrowser(this.files, this.source.browser.headless, signal,
      { server: u.origin, username: u.username, password: u.password },
      { config: this.session.state.config, prefs: this.session.state.prefs },this.gate.addonDirectory);
    this.browser = launched.browser; this.running_version = this.browser.version();
    await this.gate.attach(this.browser);
    if (this.files.backend === 'camoufox') { this.session.state.config = launched.config; this.session.state.prefs = launched.prefs; }
    this.context = await this.browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, ignoreHTTPSErrors: false,
      viewport: this.files.backend === 'camoufox' ? null : { width: 1280, height: 720 },
      storageState: this.session.state.browser_state as BrowserContextOptions['storageState'] });
    await this.context.routeWebSocket('**/*', socket => socket.close());
    // No persistent daily browser profile, no Crawlee fingerprint injection.
    this.context.on('page', page => { if (this.context!.pages().length > 1) void page.close().catch(() => {}); });
  }
  private async saveSession(page:Page):Promise<void>{
    // Playwright storageState can open hidden pages and navigate each iframe
    // origin. Read the owned frames directly, without creating unguarded traffic
    // or changing page ownership. Keep earlier origins in this private session.
    type OriginState={origin:string;localStorage:{name:string;value:string}[]};
    const prior=this.session.state.browser_state as {origins?:OriginState[]}|undefined;
    const origins=new Map((prior?.origins??[]).map(state=>[state.origin,state]));
    for(const frame of page.frames()){
      if(!/^https?:/.test(frame.url()))continue;
      let state:OriginState|null;
      try{state=await frame.evaluate(()=>{
        try{return {origin:location.origin,localStorage:Array.from({length:localStorage.length},(_,index)=>{
          const name=localStorage.key(index)!;return {name,value:localStorage.getItem(name)!};
        })};}catch(error){if(error instanceof DOMException&&error.name==='SecurityError')return null;throw error;}
      });}catch{
        if(frame.isDetached())continue;
        throw new CollectorError('STORAGE_ERROR','session','Cannot read the owned browser frame storage.');
      }
      if(state){checkedUrl(state.origin+'/',this.scope);origins.set(state.origin,state);}
    }
    this.session.state.browser_state={cookies:await this.context!.cookies(),origins:[...origins.values()].sort((a,b)=>a.origin.localeCompare(b.origin))};
    await this.session.save();
  }
  async fetch(input: string, runSignal: AbortSignal): Promise<HttpPage> {
    this.last_page = { url: null, status: null };
    const owner = new ResourceScope();
    let primary: CollectorError | undefined;
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(new CollectorError('TIMEOUT', 'browser', 'Browser page deadline reached.')), this.source.limits.browser_timeout_ms);
    owner.defer('deadline', () => clearTimeout(timeout), 0);
    const signal = AbortSignal.any([runSignal, timer.signal]);
    this.requestSignal = signal;
    let page: Page | undefined;
    let failure: CollectorError | undefined;
    let mainStatus = 200, mediaType = 'text/html', retryAfter: string | null = null, requestCount = 0, navigations = 0;
    const unbind = owner.defer('gate-binding', () => this.gate.unbind(), 10);
    const interrupt = new ResourceScope();
    interrupt.defer('gate-binding', () => unbind.release(), 0);
    interrupt.defer('browser-interrupt', async () => { await this.browser?.close(); }, 10);
    let interrupted = false;
    // The abort branch is joined only if invoked; ordinary page completion
    // keeps its reusable backend alive. Both paths share the binding handle.
    owner.defer('interrupt', async () => {
      if (interrupted) { const failure = decideCleanup(undefined, await interrupt.close()); if (failure) throw failure; }
    }, 20);
    const fail = (error: CollectorError) => { failure ??= error; timer.abort(error); };
    const abort = () => {
      interrupted = true; void interrupt.close();
    };
    owner.defer('abort-listener', () => signal.removeEventListener('abort', abort), 0);
    owner.defer('authorization', () => { this.authorizeRequest = undefined; this.guardFailure = undefined; }, 0);
    owner.defer('gate-drain', () => this.gate.idle(), 40);
    owner.defer('proxy-dispatch', () => this.dispatchChain, 40);
    owner.defer('request-signal', () => { this.requestSignal = undefined; }, 50);
    owner.defer('routes', async () => { await this.context?.unrouteAll({ behavior: 'wait' }); }, 60);
    signal.addEventListener('abort', abort, { once: true });
    try {
      checkedUrl(input, this.source);
      await this.policy.ensureRobots(new URL(input), signal);
      await this.start(signal); checkAbort(signal);
      this.proxy.last_error = null;
      this.proxy.beginByteBudget(this.source.limits.max_response_bytes);
      page = await owner.acquire('page', () => this.context!.newPage(), page => page.close(), 30);
      const currentPage = page;
      this.guardFailure=fail;
      let dispatch=Promise.resolve();
      owner.defer('gate-dispatch', () => dispatch, 40);
      this.authorizeRequest=request=>{
        const work=dispatch.then(async()=>{
          checkAbort(signal);
          const document=['Document','main_frame','sub_frame'].includes(request.type);
          const url=checkedUrl(request.url,document?this.source:this.scope);
          if(!allowedMethod(request.method,url,this.source))throw new CollectorError('POLICY_DENIED','browser_guard','Request method is outside configured read-only endpoints.');
          if(request.body_bytes<0||request.body_bytes>65536)throw new CollectorError('BUDGET_EXCEEDED','browser_guard','Request body is unavailable or exceeds 64 KiB.');
          if(request.redirect_count>this.source.limits.max_redirects)throw new CollectorError('REDIRECT_LIMIT','browser_guard','Browser redirect chain budget reached.');
          if(request.main_document&&++navigations>this.source.limits.max_redirects+1+this.source.browser.actions.length)throw new CollectorError('REDIRECT_LIMIT','browser_guard','Browser navigation budget reached.');
          if(++requestCount>this.source.limits.max_browser_requests)throw new CollectorError('BUDGET_EXCEEDED','browser_guard','Browser request budget reached.');
          if(url.protocol==='https:'){
            await this.policy.ensureRobots(url,signal);
            // A native redirect pause proves the previous response arrived.
            // Journal work before dispatch must not consume the next interval.
            await this.policy.pace(url,signal,request.redirect_count>0?Date.now():0);
          }
          checkAbort(signal);this.onRequest();this.network_requests++;
        });
        dispatch=work.catch(()=>{});return work;
      };
      await this.gate.bind(page,signal);
      page.on('response', response => {
        if (response.request().isNavigationRequest() && response.frame() === currentPage.mainFrame()) {
          this.last_page.status = response.status();
          try { this.last_page.url = checkedUrl(response.url(), this.source).href; } catch { this.last_page.url = null; }
          mainStatus = response.status(); mediaType = (response.headers()['content-type'] ?? '').split(';')[0]!.trim().toLowerCase(); retryAfter = response.headers()['retry-after'] ?? null;
        }
        if ([401, 429].includes(response.status())) fail(statusError({ status: response.status(), text: '', media_type: '', retry_after: response.headers()['retry-after'] ?? null, url: '' })!);
      });
      const download = (download: Download) => { owner.task('download-cancel', () => download.cancel()); fail(new CollectorError('POLICY_DENIED', 'browser', 'Downloads are not enabled.')); };
      const dialog = (dialog: Dialog) => { owner.task('dialog-dismiss', () => dialog.dismiss()); };
      page.on('download', download); owner.defer('download-listener', () => { currentPage.off('download', download); }, 35);
      page.on('dialog', dialog); owner.defer('dialog-listener', () => { currentPage.off('dialog', dialog); }, 35);
      page.on('crash', () => fail(new CollectorError('BROWSER_CRASH', 'browser', 'Browser page crashed.')));
      await page.goto(input, { waitUntil: 'domcontentloaded', timeout: this.source.limits.browser_timeout_ms });
      const snapshot = async (): Promise<HttpPage> => ({ url: checkedUrl(currentPage.url(), this.source).href,
        status: mainStatus, media_type: mediaType, text: await currentPage.content(), retry_after: retryAfter });
      const challenge = async (body: HttpPage) => isChallenge(body.text, body.media_type) ||
        !!(this.source.browser.challenge_selector && await currentPage.locator(this.source.browser.challenge_selector).count());
      const requireAuth = async () => {
        if (this.source.browser.auth_selector && await currentPage.locator(this.source.browser.auth_selector).count())
          throw new CollectorError('AUTH_REQUIRED', 'browser', 'Configured login marker was found.');
      };
      await requireAuth();
      let body = await snapshot();
      const waitUntil = Date.now() + this.source.limits.challenge_wait_ms;
      while (await challenge(body) && Date.now() < waitUntil) {
        checkAbort(signal); await sleep(Math.min(100, Math.max(1, waitUntil - Date.now())), undefined, { signal }); body = await snapshot();
      }
      if (await challenge(body)) throw new CollectorError(this.files.backend === 'camoufox' ? 'HUMAN_REQUIRED' : 'BLOCKED', 'validation', 'Challenge remains after bounded local processing; no target content was accepted.');
      const statusFailure = statusError(body); if (statusFailure) throw statusFailure;
      for (const action of this.source.browser.actions) {
        if (action.type === 'click') await page.locator(action.selector).click({ timeout: this.source.limits.browser_timeout_ms });
        else await page.mouse.wheel(0, action.pixels);
        checkAbort(signal);
      }
      if (this.source.browser.wait_selector) {
        try { await page.locator(this.source.browser.wait_selector).first().waitFor({ state: 'attached', timeout: Math.min(5000, this.source.limits.browser_timeout_ms) }); }
        catch { if (signal.aborted) throw abortError(signal); throw new CollectorError('CONTENT_INVALID', 'validation', 'Required browser selector did not appear.'); }
      }
      await this.gate.idle(); checkAbort(signal);
      if (failure) throw failure;
      if (this.proxy.last_error) throw this.proxy.last_error;
      await requireAuth(); body = await snapshot();
      if (await challenge(body)) throw new CollectorError('BLOCKED', 'validation', 'A challenge appeared after page interaction.');
      const finalError = statusError(body); if (finalError) throw finalError;
      if (Buffer.byteLength(body.text) > this.source.limits.max_response_bytes) throw new CollectorError('CONTENT_TOO_LARGE', 'browser', 'Rendered DOM exceeds the byte budget.');
      await this.saveSession(currentPage);
      return body;
    } catch (error) {
      const caught = error instanceof CollectorError ? error
        : /certificate|ssl|cert_/i.test(String(error)) ? new CollectorError('TLS_ERROR', 'browser', 'Browser TLS validation failed.')
        : /timeout/i.test(String(error)) ? new CollectorError('TIMEOUT', 'browser', 'Browser operation exceeded its deadline.')
        : new CollectorError(this.browser?.isConnected() ? 'NETWORK_ERROR' : 'BROWSER_CRASH', 'browser', 'Browser page could not complete.');
      const deadline = timer.signal.aborted ? abortError(timer.signal) : undefined;
      const observed = runSignal.aborted ? abortError(runSignal) : failure ?? deadline ?? this.proxy.last_error ?? undefined;
      primary = decideOperationFailure(undefined, caught, observed, [failure, deadline, this.proxy.last_error ?? undefined]);
      throw primary;
    } finally {
      const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure;
    }
  }

  async close(): Promise<void> {
    try { await finalize([() => this.gate.unbind(), async () => { await this.browser?.close(); }, () => this.proxy.close(), () => this.gate.close(), () => this.session.close()]); }
    finally { this.browser = undefined; this.context = undefined; }
  }
}
