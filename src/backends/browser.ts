import type { Page, Download, Dialog, Frame, Response } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SourceConfig } from '../contracts/schemas.js';
import { checkedUrl, allowedMethod } from '../config/index.js';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { BrowserRequestGate, type BrowserAuthorization } from './request-gate.js';
import { ChromiumPageRequests, GuardProxy } from './guard-proxy.js';
import { ImpitBackend, isChallenge, statusError, type HttpPage } from './impit.js';
import type { BrowserFiles } from './browser-files.js';
import { SessionStore } from '../storage/session-store.js';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';
import { BrowserResources, checkedBrowserStorage } from './browser-resources.js';
import { browserError } from './browser-errors.js';

// A page can report a crash before the last response arrives. The first
// interrupt stops the browser, but the run still has to honor a known 429.
function pageOutcome(primary?: CollectorError, reported?: CollectorError): CollectorError | undefined {
  if (!primary) return reported;
  if (!reported || ['STORAGE_ERROR', 'INTERNAL_ERROR', 'PAUSED', 'CANCELLED', 'RATE_LIMITED'].includes(primary.code) ||
      (primary.code === 'BUDGET_EXCEEDED' && primary.stage === 'runtime')) return primary;
  if (reported.code === 'RATE_LIMITED') return reported;
  if (reported.code === 'AUTH_REQUIRED' &&
      ['TIMEOUT', 'NETWORK_ERROR', 'BROWSER_CRASH', 'CONTENT_INVALID', 'BLOCKED', 'CAPABILITY_UNAVAILABLE'].includes(primary.code))
    return reported;
  return primary;
}

// An in-flight robots or pacing check can settle after the page is unbound.
// Transport errors during shutdown are expected, but these results remain binding.
function isDispatchFailure(error: unknown): error is CollectorError {
  return error instanceof CollectorError &&
    (error.code === 'STORAGE_ERROR' || error.code === 'RATE_LIMITED' || error.code === 'AUTH_REQUIRED');
}

export class BrowserBackend {
  private generation: BrowserResources;
  private readonly owner = new ResourceScope();
  private readonly operations = new OperationGroup();
  private readonly stopped = new AbortController();
  private readonly finish = onceAsync(async () => {
    const failure = decideCleanup(undefined, await this.owner.close()); if (failure) throw failure;
  });
  private get browser() { return this.generation.browser; }
  private get context() { return this.generation.context; }
  private get proxy() { return this.generation.proxy; }
  private get gate() { return this.generation.gate; }
  private authorizeRequest?: BrowserAuthorization;
  private guardFailure?: (error:CollectorError)=>void;
  private readonly session = new SessionStore();
  private readonly scope: SourceConfig;
  private requestSignal?: AbortSignal;
  private dispatchSignal?: AbortSignal;
  private dispatchChain: Promise<void> = Promise.resolve();
  network_requests = 0;
  get running_version(): string | null { return this.generation.version; }
  last_page: { url: string | null; status: number | null } = { url: null, status: null };
  constructor(private readonly source: SourceConfig, private readonly files: BrowserFiles,
    private readonly policy: ImpitBackend, private readonly dataDir: string, private readonly onRequest: () => void = () => {},
    private readonly limited?: (retryAfterMs: number | null) => void) {
    this.scope = { ...source, allowed_hosts: [...new Set([...source.allowed_hosts, ...source.resource_hosts])] };
    this.generation = this.createGeneration();
    this.owner.defer('stop', () => { this.operations.stop(); this.stopped.abort(new CollectorError('CANCELLED', 'browser', 'The browser backend is closing.')); }, 0);
    this.owner.defer('interrupt-generation', async () => { const failure = decideCleanup(undefined, await this.generation.interrupt()); if (failure) throw failure; }, 10);
    this.owner.defer('active-operation', () => this.operations.drain(), 20);
    this.owner.defer('generation', async () => { const failure = decideCleanup(undefined, await this.generation.close()); if (failure) throw failure; }, 30);
  }
  private createGeneration(): BrowserResources {
    const gate = this.createGate();
    return new BrowserResources(this.source, this.files, gate, this.createProxy(gate), this.session, this.dataDir);
  }
  private createGate():BrowserRequestGate {
    return new BrowserRequestGate(this.files.backend, async (request, checkFrame)=>{
      if(!this.authorizeRequest)throw new CollectorError('POLICY_DENIED','browser_guard','No active page owns this request.');
      return this.authorizeRequest(request, checkFrame);
    },error=>this.guardFailure?.(error));
  }
  private createProxy(gate: BrowserRequestGate): GuardProxy {
    const proxy = new GuardProxy(this.scope, async (url, headers) => {
      // Capture the owning page before joining the queue. A later page must
      // never supply a signal to a request left over from this one.
      const signal = this.requestSignal, dispatchSignal = this.dispatchSignal;
      if (!signal || !dispatchSignal) throw new CollectorError('POLICY_DENIED', 'scope', 'No active page owns this request.');
      const report = this.guardFailure;
      const work = this.dispatchChain.then(async () => {
        checkAbort(dispatchSignal);
        // No fetch metadata: conservatively use the narrower document scope.
        const resource = headers['sec-fetch-dest'];
        checkedUrl(url.href, resource && !['document', 'iframe', 'frame'].includes(String(resource)) ? this.scope : this.source);
        await this.policy.ensureRobots(url, signal, dispatchSignal);
        checkAbort(dispatchSignal);
        await this.policy.pace(url, dispatchSignal);
        checkAbort(dispatchSignal);
      });
      this.dispatchChain = work.catch(error => {
        if (isDispatchFailure(error)) report?.(error);
      });
      await work;
    },gate);
    // Only the local guard may operate during browser startup and session
    // restoration. No page owns a forward request or CONNECT tunnel yet.
    proxy.endByteBudget();
    return proxy;
  }
  private async start(signal: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (this.generation.usable) return;
    if (this.generation.started) {
      const failure = decideCleanup(undefined, await this.generation.close()); if (failure) throw failure;
      checkAbort(signal); this.generation = this.createGeneration();
    }
    await this.generation.start(signal);
  }
  private async saveSession(page: Page, checkCapture: () => void): Promise<void> {
    // Playwright storageState can open hidden pages and navigate each iframe
    // origin. Read the owned frames directly, without creating unguarded traffic
    // or changing page ownership. Keep earlier origins in this private session.
    type OriginState={origin:string;localStorage:{name:string;value:string}[]};
    const prior=this.session.state.browser_state as {origins?:OriginState[]}|undefined;
    const origins=new Map((prior?.origins??[]).map(state=>[state.origin,state]));
    for(const frame of page.frames()){
      checkCapture();
      if(!/^https?:/.test(frame.url()))continue;
      let state:OriginState|null;
      try{state=await frame.evaluate(()=>{
        try{return {origin:location.origin,localStorage:Array.from({length:localStorage.length},(_,index)=>{
          const name=localStorage.key(index)!;return {name,value:localStorage.getItem(name)!};
        })};}catch(error){if(error instanceof DOMException&&error.name==='SecurityError')return null;throw error;}
      });}catch(error){
        if (error instanceof CollectorError) throw error;
        // Interrupting the browser can reject evaluate() before the frame
        // detaches. Check the cause before inferring a storage failure.
        checkCapture();
        if (frame.isDetached()) {
          if (frame !== page.mainFrame()) continue;
          throw new CollectorError('CONTENT_INVALID', 'browser', 'Main frame detached during capture.');
        }
        throw new CollectorError('STORAGE_ERROR','session','Cannot read the owned browser frame storage.');
      }
      checkCapture();
      if (state === null) continue; // Storage access denied by the browser.
      if (typeof state?.origin !== 'string')
        throw new CollectorError('STORAGE_ERROR', 'session', 'Invalid private browser storage.');
      checkedUrl(state.origin + '/', this.scope);
      origins.set(state.origin, state);
    }
    checkCapture();
    const cookies = await this.context!.cookies();
    checkCapture();
    const snapshot = checkedBrowserStorage({ cookies, origins: [...origins.values()] }, this.source, this.files.backend);
    snapshot.origins.sort((a, b) => a.origin.localeCompare(b.origin));
    const previous = this.session.state;
    const next = { ...previous, browser_state: snapshot };
    this.session.state = next;
    try { await this.session.save(); }
    catch (error) {
      // A rejected write (for example, the session byte limit) must not
      // replace the in-memory snapshot or undo a concurrent invalidation.
      if (this.session.state === next) this.session.state = previous;
      throw error;
    }
  }
  fetch(input: string, runSignal: AbortSignal): Promise<HttpPage> {
    if (this.stopped.signal.aborted) return Promise.reject(abortError(this.stopped.signal));
    if (this.operations.size) return Promise.reject(new CollectorError('INTERNAL_ERROR', 'browser', 'One browser backend can own only one active page operation.'));
    return this.operations.run(() => this.fetchPage(input, AbortSignal.any([runSignal, this.stopped.signal])));
  }
  private async fetchPage(input: string, runSignal: AbortSignal): Promise<HttpPage> {
    this.last_page = { url: null, status: null };
    const owner = new ResourceScope();
    let primary: CollectorError | undefined;
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(new CollectorError('TIMEOUT', 'browser', 'Browser page deadline reached.')), this.source.limits.browser_timeout_ms);
    owner.defer('deadline', () => clearTimeout(timeout), 0);
    const signal = AbortSignal.any([runSignal, timer.signal]);
    this.requestSignal = signal;
    let page: Page | undefined;
    const pageLost = () => {
      if (!page) return false;
      try { return !!page.isClosed?.() || (!!this.browser && !this.generation.usable); }
      catch { return true; }
    };
    let failure: CollectorError | undefined;
    let unexpectedClose: CollectorError | undefined;
    let activeProxy: GuardProxy | undefined;
    let mainStatus: number | null = 200, mediaType = 'text/html', retryAfter: string | null = null, requestCount = 0, navigations = 0;
    const mainResponseError = () => mainStatus !== null && mainStatus >= 400
      ? statusError({ url: this.last_page.url ?? input, status: mainStatus, media_type: mediaType, text: '', retry_after: retryAfter })!
      : undefined;
    const unbind = owner.defer('gate-binding', () => this.gate.unbind(), 10);
    const interrupt = new ResourceScope();
    interrupt.defer('browser-interrupt', async () => { const failure = decideCleanup(undefined, await this.generation.interrupt()); if (failure) throw failure; }, 0);
    interrupt.defer('gate-binding', () => unbind.release(), 10);
    let interrupted = false;
    // The abort branch is joined only if invoked; ordinary page completion
    // keeps its reusable backend alive. Both paths share the binding handle.
    owner.defer('interrupt', async () => {
      if (interrupted) { const failure = decideCleanup(undefined, await interrupt.close()); if (failure) throw failure; }
    }, 5);
    let authFailed = false;
    // The transport may report a different error, or stop reporting entirely
    // after unbind. Keep the first failed write until all page work has joined.
    const rememberStorage = (error: unknown) => {
      if (error instanceof CollectorError && error.code === 'STORAGE_ERROR' && failure?.code !== 'STORAGE_ERROR')
        failure = error;
    };
    const stopDispatch = new AbortController();
    const fail = (error: CollectorError) => {
      rememberStorage(error);
      failure = pageOutcome(failure, error);
      // During close, admission is already stopped. Aborting the page here
      // would discard other in-flight policy responses and their deadlines.
      if (!stopDispatch.signal.aborted) timer.abort(error);
    };
    const observeDispatch = (error: unknown) => {
      if (isDispatchFailure(error)) fail(error);
    };
    const failResponse = (error: CollectorError) => {
      // An anonymous robots check can also report AUTH_REQUIRED. Only a
      // response from this page is evidence about its browser session.
      if (error.code === 'AUTH_REQUIRED') authFailed = true;
      // Policy and batch dispatches already recorded their deadline. Only
      // a response from the page itself starts a new cooldown here.
      if (error.code === 'RATE_LIMITED') {
        // This callback can run inside a Playwright event listener. Propagate
        // journal failures through the operation instead of throwing from it.
        try { this.limited?.(error.retry_after_ms); }
        catch (cause) {
          rememberStorage(cause instanceof CollectorError && cause.code === 'STORAGE_ERROR' ? cause
            : new CollectorError('STORAGE_ERROR', 'storage', 'Could not persist browser cooldown.'));
        }
      }
      fail(error);
    };
    const abort = () => {
      interrupted = true;
      // A navigation can remain pending while the browser shuts down.
      // Retire its proxy work before a delayed lookup can start forwarding.
      void transfers.release();
      void interrupt.close();
    };
    // Closing stops new sends, including redirects inside a robots check.
    // Join the current exchange so a late 429 or failed write is still observed.
    owner.defer('abort-listener', () => signal.removeEventListener('abort', abort), 0);
    owner.defer('authorization', () => {
      this.authorizeRequest = undefined;
      this.dispatchSignal = undefined;
      this.guardFailure = observeDispatch;
      stopDispatch.abort(new CollectorError('POLICY_DENIED', 'scope', 'No active page owns this request.'));
    }, 0);
    const transfers = owner.defer('proxy-transfers', () => activeProxy?.endByteBudget(), 0);
    owner.defer('failure-listener', () => { this.guardFailure = undefined; }, 50);
    owner.defer('gate-drain', () => this.gate.idle(), 40);
    owner.defer('proxy-dispatch', () => this.dispatchChain, 40);
    // A 401 can be observed while goto rejects, the session is being saved,
    // or the page is closing. Invalidate only after these operations settle.
    owner.defer('invalidate-session', async () => {
      if (!authFailed || !this.source.session_clear_on_auth_failure) return;
      try { await this.session.invalidate(); }
      catch (cause) {
        if (cause instanceof CollectorError && cause.code === 'STORAGE_ERROR') throw cause;
        throw new CollectorError('STORAGE_ERROR', 'session', 'Could not invalidate private browser state.');
      }
    }, 45);
    owner.defer('invalidate-generation', async () => {
      if (!authFailed || !this.source.session_clear_on_auth_failure) return;
      const error = decideCleanup(undefined, await this.generation.interrupt());
      if (error) throw error;
    }, 50);
    owner.defer('request-signal', () => { this.requestSignal = undefined; }, 50);
    owner.defer('routes', async () => { await this.context?.unrouteAll({ behavior: 'wait' }); }, 60);
    try {
      checkAbort(signal);
      checkedUrl(input, this.source);
      await this.policy.ensureRobots(new URL(input), signal);
      // The policy client handles its own cancellation. Interrupting a
      // generation before start would leave the next page a stopped browser.
      signal.addEventListener('abort', abort, { once: true });
      await this.start(signal); checkAbort(signal);
      page = await owner.acquire('page', () => this.generation.newPage(), page => page.close(), 30);
      // Interrupting the browser is asynchronous. A late page or navigation
      // can still resolve successfully. Keep ownership but stop issuing work.
      checkAbort(signal);
      const currentPage = page;
      // A page can disappear while its protocol binding is being installed.
      // Stop its transfers immediately, but ignore our own page.close() and
      // the close notification resulting from an earlier interruption.
      const onClose = () => {
        if (signal.aborted || stopDispatch.signal.aborted) return;
        const reason = activeProxy?.last_error ?? mainResponseError();
        if (reason) return fail(reason);
        unexpectedClose = new CollectorError('BROWSER_CRASH', 'browser', 'Browser page closed during collection.');
        fail(unexpectedClose);
      };
      const checkPage = () => {
        checkAbort(signal);
        // A late successful reply can precede the close notification.
        if (pageLost()) {
          onClose();
          checkAbort(signal);
        }
      };
      let acceptingEvents = true;
      const onCrash = () => {
        if (acceptingEvents) fail(new CollectorError('BROWSER_CRASH', 'browser', 'Browser page crashed.'));
      };
      // Keep responses and crashes during page.close(), then revoke queued
      // callbacks before detaching the first listener.
      owner.defer('page-events', () => { acceptingEvents = false; }, 35);
      owner.defer('close-listener', () => { currentPage.off('close', onClose); }, 35);
      page.on('close', onClose);
      // Either owner can notify us first while the page is still awaiting a
      // protocol reply. Remove only this fetch's callbacks from shared objects.
      const context = this.context, browser = this.browser;
      owner.defer('context-close-listener', () => { context?.off?.('close', onClose); }, 35);
      context?.on?.('close', onClose);
      owner.defer('disconnect-listener', () => { browser?.off?.('disconnected', onClose); }, 35);
      browser?.on?.('disconnected', onClose);
      owner.defer('crash-listener', () => { currentPage.off('crash', onCrash); }, 35);
      page.on('crash', onCrash);
      checkPage();
      this.guardFailure=fail;
      const dispatchSignal = AbortSignal.any([signal, stopDispatch.signal]);
      this.dispatchSignal = dispatchSignal;
      const requests = this.files.build === 'chromium-full' ? new ChromiumPageRequests() : undefined;
      let dispatch=Promise.resolve();
      owner.defer('gate-dispatch', () => dispatch, 40);
      this.authorizeRequest=(request, checkFrame)=>{
        const work=dispatch.then(async()=>{
          checkAbort(dispatchSignal);
          const queued = checkFrame?.();
          if (queued) { await queued; checkAbort(dispatchSignal); }
          const document=['Document','main_frame','sub_frame'].includes(request.type);
          // Cancel explicitly unwanted assets at the native pause point, before
          // DNS, robots or proxy dispatch. Count the work even when no bytes
          // leave the browser. Redirects, frames and API calls remain strict.
          const omit = this.source.browser.omit_assets;
          if (omit && !request.main_document &&
              request.method === 'GET' && request.body_bytes === 0 && request.redirect_count === 0 &&
              ['Image','Font','Stylesheet','Script','Media','image','font','stylesheet','script','media'].includes(request.type)) {
            const asset = URL.parse(request.url);
            if (asset && !asset.username && !asset.password && ['http:', 'https:'].includes(asset.protocol)
                && ((omit.includes('images') && request.type.toLowerCase() === 'image') ||
                    (omit.includes('external') && !this.scope.allowed_hosts.includes(asset.hostname)))) {
              if (++requestCount > this.source.limits.max_browser_requests)
                throw new CollectorError('BUDGET_EXCEEDED','browser_guard','Browser request budget reached.');
              return 'omit' as const;
            }
          }
          const url=checkedUrl(request.url,document?this.source:this.scope);
          if(!allowedMethod(request.method,url,this.source))throw new CollectorError('POLICY_DENIED','browser_guard','Request method is outside configured read-only endpoints.');
          if(request.body_bytes<0||request.body_bytes>65536)throw new CollectorError('BUDGET_EXCEEDED','browser_guard','Request body is unavailable or exceeds 64 KiB.');
          if(request.redirect_count>this.source.limits.max_redirects)throw new CollectorError('REDIRECT_LIMIT','browser_guard','Browser redirect chain budget reached.');
          if(request.main_document&&++navigations>this.source.limits.max_redirects+1+this.source.browser.actions.length)throw new CollectorError('REDIRECT_LIMIT','browser_guard','Browser navigation budget reached.');
          if(++requestCount>this.source.limits.max_browser_requests)throw new CollectorError('BUDGET_EXCEEDED','browser_guard','Browser request budget reached.');
          if(url.protocol==='https:'){
            await this.policy.ensureRobots(url,signal,dispatchSignal);
            checkAbort(dispatchSignal);
            const checked = checkFrame?.();
            if (checked) { await checked; checkAbort(dispatchSignal); }
            // A native redirect pause proves the previous response arrived.
            // Journal work before dispatch must not consume the next interval.
            await this.policy.pace(url,dispatchSignal,request.redirect_count>0?Date.now():0);
          }
          checkAbort(dispatchSignal);
          const ready = checkFrame?.();
          if (ready) { await ready; checkAbort(dispatchSignal); }
          this.onRequest();
          this.network_requests++;
          requests?.add(request.method, url);
        });
        dispatch = work.then(() => {}, observeDispatch);
        return work;
      };
      await this.gate.bind(page,signal); checkPage();
      // Keep the retired transfer group closed throughout page creation and
      // binding. Late traffic cannot acquire the next page's error slot.
      activeProxy = this.proxy;
      activeProxy.beginByteBudget(this.source.limits.max_response_bytes, requests);
      // The response and the frame commit can straddle a DOM read. A reload
      // can replace the document without changing either its URL or status.
      let mainRevision = 0;
      const onNavigation = (frame: Frame) => {
        if (!acceptingEvents) return;
        try {
          if (frame === currentPage.mainFrame()) mainRevision++;
        } catch (error) {
          fail(error instanceof CollectorError ? error
            : new CollectorError('NETWORK_ERROR', 'browser', 'Browser navigation metadata is unavailable.'));
        }
      };
      const onResponse = (response: Response) => {
        if (!acceptingEvents) return;
        let status: number | undefined, delay: string | null = null;
        try {
          // Navigation can precede frame creation. Capture a page-wide 401
          // or 429 before asking Playwright for the owning frame.
          status = response.status();
          const headers = status === 401 || status === 429 ? response.headers() : undefined;
          delay = headers?.['retry-after'] ?? null;
          if (response.request().isNavigationRequest() && response.frame() === currentPage.mainFrame()) {
            mainRevision++;
            // The local handshake is not a response from the target. Require
            // a subsequent document response before accepting any content.
            const challenge = status === 407 ? response.headers() : undefined;
            if (challenge && activeProxy?.isLocalChallenge(challenge)) {
              mainStatus = null;
              return;
            }
            this.last_page.status = mainStatus = status;
            try { this.last_page.url = checkedUrl(response.url(), this.source).href; } catch { this.last_page.url = null; }
            const fields = headers ?? challenge ?? response.headers();
            mediaType = (fields['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
            retryAfter = fields['retry-after'] ?? null;
          }
        } catch (error) {
          // Event emitters do not propagate failures to the awaiting fetch.
          // An unreadable navigation must not silently inherit status 200.
          if (status !== 401 && status !== 429) {
            fail(error instanceof CollectorError ? error
              : new CollectorError('NETWORK_ERROR', 'browser', 'Browser response metadata is unavailable.'));
            return;
          }
          rememberStorage(error);
        }
        if (status === 401 || status === 429)
          failResponse(statusError({ status, text: '', media_type: '', retry_after: delay, url: '' })!);
      };
      owner.defer('response-listener', () => { currentPage.off('response', onResponse); }, 35);
      owner.defer('navigation-listener', () => { currentPage.off('framenavigated', onNavigation); }, 35);
      page.on('response', onResponse);
      page.on('framenavigated', onNavigation);
      const download = (download: Download) => {
        if (!acceptingEvents) return;
        owner.task('download-cancel', () => download.cancel());
        fail(new CollectorError('POLICY_DENIED', 'browser', 'Downloads are not enabled.'));
      };
      const dialog = (dialog: Dialog) => {
        if (acceptingEvents) owner.task('dialog-dismiss', () => dialog.dismiss());
      };
      owner.defer('download-listener', () => { currentPage.off('download', download); }, 35);
      page.on('download', download);
      owner.defer('dialog-listener', () => { currentPage.off('dialog', dialog); }, 35);
      page.on('dialog', dialog);
      checkPage();
      await page.goto(input, { waitUntil: 'domcontentloaded', timeout: this.source.limits.browser_timeout_ms });
      checkPage();
      const snapshot = async (url = currentPage.url()): Promise<HttpPage> => {
        if (mainStatus === null)
          throw new CollectorError('NETWORK_ERROR', 'browser', 'No target response after the local proxy handshake.', true);
        return { url: checkedUrl(url, this.source).href, status: mainStatus, media_type: mediaType,
          text: await currentPage.content(), retry_after: retryAfter };
      };
      const challenge = async (body: HttpPage) => isChallenge(body.text, body.media_type) ||
        !!(this.source.browser.challenge_selector && await currentPage.locator(this.source.browser.challenge_selector).count());
      const requireAuth = async () => {
        if (this.source.browser.auth_selector && await currentPage.locator(this.source.browser.auth_selector).count())
          throw new CollectorError('AUTH_REQUIRED', 'browser', 'Configured login marker was found.');
      };
      await requireAuth(); checkPage();
      let body = await snapshot();
      checkPage();
      const waitUntil = Date.now() + this.source.limits.challenge_wait_ms;
      while (await challenge(body) && Date.now() < waitUntil) {
        checkPage(); await sleep(Math.min(100, Math.max(1, waitUntil - Date.now())), undefined, { signal });
        checkPage(); body = await snapshot(); checkPage();
      }
      checkPage();
      if (await challenge(body)) throw new CollectorError(this.files.backend === 'camoufox' ? 'HUMAN_REQUIRED' : 'BLOCKED', 'validation', 'Challenge remains after bounded local processing; no target content was accepted.');
      checkPage();
      const statusFailure = statusError(body); if (statusFailure) throw statusFailure;
      for (const action of this.source.browser.actions) {
        if (action.type === 'click') await page.locator(action.selector).click({ timeout: this.source.limits.browser_timeout_ms });
        else await page.mouse.wheel(0, action.pixels);
        checkPage();
      }
      if (this.source.browser.wait_selector) {
        try { await page.locator(this.source.browser.wait_selector).first().waitFor({ state: 'attached', timeout: Math.min(5000, this.source.limits.browser_timeout_ms) }); }
        catch (error) {
          if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error;
          checkPage();
          throw new CollectorError('CONTENT_INVALID', 'validation', 'Required browser selector did not appear.');
        }
        checkPage();
      }
      await this.gate.idle(); checkPage();
      // Actions may navigate. Once final validation begins, the marker,
      // DOM, screenshot and session must refer to the same main document.
      const revision = mainRevision, captureUrl = currentPage.url();
      const checkCapture = () => {
        checkPage();
        if (failure) throw failure;
        if (activeProxy?.last_error) throw activeProxy.last_error;
        if (revision !== mainRevision || currentPage.url() !== captureUrl)
          throw mainResponseError() ?? new CollectorError('CONTENT_INVALID', 'browser', 'Page changed during capture.');
      };
      checkCapture();
      try {
        await requireAuth(); checkCapture();
        body = await snapshot(captureUrl); checkCapture();
        const challenged = await challenge(body);
        checkCapture();
        if (challenged) throw new CollectorError('BLOCKED', 'validation', 'A challenge appeared after page interaction.');
        const finalError = statusError(body); if (finalError) throw finalError;
        if (Buffer.byteLength(body.text) > this.source.limits.max_response_bytes) throw new CollectorError('CONTENT_TOO_LARGE', 'browser', 'Rendered DOM exceeds the byte budget.');
        if (this.source.evidence?.screenshot) {
          body.screenshot = await currentPage.screenshot({ type: 'png', fullPage: false, timeout: this.source.limits.browser_timeout_ms });
          checkCapture();
          await this.gate.idle(); checkCapture();
        }
        await this.saveSession(currentPage, checkCapture);
        checkCapture();
        return body;
      } catch (error) {
        // Navigation may destroy the execution context instead of allowing
        // the read to finish. Preserve the new response and its retry policy.
        if (!(error instanceof CollectorError)) checkCapture();
        throw error;
      }
    } catch (error) {
      const lost = pageLost();
      const caught = browserError(error, !lost && this.generation.usable);
      // Closing can precede a more specific navigation diagnostic. Only
      // refine our fallback, never an explicit crash or a policy failure.
      if (unexpectedClose && failure === unexpectedClose && (caught.code === 'TIMEOUT' || caught.code === 'TLS_ERROR'))
        failure = caught;
      if (caught.code === 'AUTH_REQUIRED' && caught.stage === 'browser') authFailed = true;
      const deadline = timer.signal.aborted ? abortError(timer.signal) : undefined;
      const proxyFailure = activeProxy?.last_error ?? undefined;
      // goto or an early DOM read can reject after the main response. Only
      // replace a generic browser diagnostic, never a classified failure.
      const generic = caught.code === 'NETWORK_ERROR' || (lost && caught.code === 'BROWSER_CRASH');
      const response = caught !== error && generic ? mainResponseError() : undefined;
      const observed = runSignal.aborted ? abortError(runSignal) : failure ?? deadline ?? proxyFailure ?? response;
      primary = decideOperationFailure(undefined, caught, observed, [failure, deadline, proxyFailure]);
      rememberStorage(primary);
      // A protocol rejection may precede the close event. Retire the same
      // resources as the event handler, keeping the error selected above.
      if (lost && !signal.aborted) timer.abort(primary);
      throw primary;
    } finally {
      const pageReleases = await owner.close();
      // A failed release can leave a live page or listener in a connected
      // context. Interrupt it before another fetch can reuse the generation.
      const releases = pageReleases.length && this.generation.usable
        ? [...pageReleases, ...await this.generation.interrupt()] : pageReleases;
      observeDispatch(activeProxy?.last_error);
      // Re-evaluate after page.close() has delivered any remaining responses.
      const error = decideCleanup(failure?.code === 'STORAGE_ERROR' ? failure : pageOutcome(primary, failure), releases);
      // The abort listener is detached before close. A run stop can still
      // arrive while responses drain or the session is being invalidated.
      if (error?.code !== 'STORAGE_ERROR' && error?.code !== 'INTERNAL_ERROR') checkAbort(runSignal);
      if (error) throw error;
    }
  }

  close(): Promise<void> { return this.finish(); }
}
