import { parseUniqueJson, roundTripsAsNumber } from '../adapters/plain-json.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type http from 'node:http';
import type { Browser, Frame, Page, CDPSession } from 'playwright';
import { z } from 'zod';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import { ResourceScope, type CleanupFailure } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';

const decisionSchema = z.strictObject({url:z.string().max(8192), method:z.string().max(20), type:z.string().max(40),
  redirect_count:z.number().int().min(0).max(10000), body_bytes:z.number().int().min(-1).max(2147483647)});
const bindingIdSchema=z.string().regex(/^[a-f0-9]{32}$/);
const acknowledgementSchema=z.strictObject({binding_id:bindingIdSchema,tab_id:z.number().int().min(0).max(2147483647)});
const restoreSchema=z.strictObject({url:z.string().max(8192),tab_id:z.number().int().min(0).max(2147483647)});
const checkSchema=decisionSchema.extend({binding_id:bindingIdSchema});
const bindingSchema = z.object({ binding_id: bindingIdSchema });
type Restoration = { pending: Set<string>; signal: AbortSignal; tab?: number };

function controlMessage(chunks: Buffer[]): unknown {
  // The extension sends UTF-8 JSON without a BOM. Keep the BOM in the text
  // so that JSON.parse rejects it. Mark lossy numbers as invalid for the
  // numeric schemas without failing a new page for an old binding's counts.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  return parseUniqueJson(text, (value, token) => roundTripsAsNumber(value, token) ? value : Number.NaN);
}
export type BrowserDispatch = z.infer<typeof decisionSchema> & {main_document:boolean};
// Chromium documents can lose their frame during asynchronous policy checks.
// In that case do not commit the request count or the proxy grant.
type FrameCheck = () => void | Promise<void>;
export type BrowserAuthorization = (request: BrowserDispatch, checkFrame?: FrameCheck) => Promise<void | 'omit'>;
interface FrameProof {
  valid(): boolean;
  path: string[];
  revision: number;
}
// A renderer can close between enumerating page.frames() and releasing
// its temporary session. The protocol error alone also describes a crash.
function closedProbe(error: unknown, frame: Frame): boolean {
  return error instanceof Error && !(error instanceof CollectorError) &&
    /^(?:browserContext\.newCDPSession|cdpSession\.(?:send|detach)): Target page, context or browser has been closed$/.test(error.message) &&
    frame.isDetached();
}
export interface LocalProxyHandler { readonly localOnly?: boolean; accepts(url:string):boolean; handle(req:http.IncomingMessage,res:http.ServerResponse):Promise<void> }

// Browser-native pause points. TLS remains end-to-end; no response refetch or local CA.
export class BrowserRequestGate implements LocalProxyHandler {
  readonly controlUrl = 'http://collector-guard.invalid/' + randomBytes(32).toString('hex');
  addonDirectory?: string;
  // Playwright seeds storage using a hidden, route-fulfilled empty page.
  // While it does so, the proxy must reject *every* upstream connection.
  private restore?: Restoration;
  get localOnly(): boolean { return this.restore !== undefined; }
  private session?: CDPSession;
  private ownerSession?: CDPSession;
  private page?: Page;
  // Each bind has its own signal, even if the page or caller signal is reused.
  // Unbind aborts it before clearing the page and detaching its listeners.
  private pageSignal?: AbortSignal;
  private mainFrame = '';
  private binding?:{id:string;url:string;acknowledged:boolean;tabId:number|null;ready:Promise<void>;resolve:()=>void};
  // Each attachment has a distinct identity even if a renderer reuses an ID.
  private readonly ownedFrames = new Map<string, { parent?: string }>();
  // A child seen only in an isolated renderer has no attachment in the
  // top page's map. Keep removals only for the lifetime of each lookup.
  private readonly frameProbes = new Set<Set<string>>();
  private detachRevision = 0;
  private readonly pending=new Set<string>();
  private readonly owner = new ResourceScope();
  private readonly cdp = new ResourceScope();
  private readonly directories = new ResourceScope();
  private readonly callbacks = new ResourceScope();
  private readonly initialization = new OperationGroup();
  private readonly dispatches = new OperationGroup();
  private readonly stopped = new AbortController();
  private readonly disconnected = new AbortController();
  private bindingStarting = false;
  private unbindOnce = onceAsync(async () => {});
  private readonly prepareOnce = onceAsync(() => this.initialization.run(() => this.prepareFiles()));
  private readonly finish = onceAsync(async () => {
    const failure = decideCleanup(undefined, await this.owner.close()); if (failure) throw failure;
  });
  private readonly redirects = new Map<string,number>();
  private readyResolve!: () => void;
  private readonly ready = new Promise<void>(resolve => {this.readyResolve=resolve;});
  constructor(private readonly backend:'chromium'|'camoufox',
    private readonly authorize: BrowserAuthorization,
    private readonly fail:(error:CollectorError)=>void) {
    this.owner.defer('stop', () => { this.initialization.stop(); this.stopped.abort(new CollectorError('CANCELLED', 'browser_guard', 'The request gate is closing.')); }, 0);
    this.owner.defer('binding', () => this.unbind(), 10);
    this.owner.child('browser-cdp', this.cdp, 20);
    this.owner.defer('initialization', () => this.initialization.drain(), 30);
    this.owner.child('callbacks', this.callbacks, 40);
    this.owner.child('directories', this.directories, 50);
  }
  accepts(url:string):boolean{return url === this.controlUrl+'/restore' || url === this.controlUrl+'/ready' || url === this.controlUrl+'/bound' || url === this.controlUrl+'/check' || url===this.binding?.url;}
  prepare(): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.reject(abortError(this.stopped.signal));
    return this.prepareOnce();
  }
  private async prepareFiles():Promise<void>{
    checkAbort(this.stopped.signal);
    if(this.backend!=='camoufox')return;
    this.addonDirectory=await this.directories.acquire('addon', () => mkdtemp(join(tmpdir(),'web-collector-gate-')), async directory => { await rm(directory,{recursive:true,force:true}); if(this.addonDirectory===directory)this.addonDirectory=undefined; });
    checkAbort(this.stopped.signal);
    await writeFile(join(this.addonDirectory,'manifest.json'),JSON.stringify({manifest_version:2,name:'Web Collector local request guard',version:'1.0.0',
      permissions:['webRequest','webRequestBlocking','<all_urls>'],background:{scripts:['background.js']},
      browser_specific_settings:{gecko:{id:'web-collector-guard@local.invalid'}},incognito:'spanning'}),{mode:0o600});
    const background=`const control=${JSON.stringify(this.controlUrl)};let owner=null;const requests=new Map();
const internal=url=>['/ready','/bound','/check','/restore'].some(path=>url===control+path);
const bindingId=url=>url.startsWith(control+'/bind/')&&/^[a-f0-9]{32}$/.test(url.slice((control+'/bind/').length))?url.slice((control+'/bind/').length):null;
browser.webRequest.onBeforeRequest.addListener(async request=>{
  if(internal(request.url))return {};
  const id=bindingId(request.url);
  if(id){
    if(request.method!=='GET'||request.tabId<0)return {cancel:true};
    const candidate={tab:request.tabId,id};owner=candidate;requests.clear();
    try{
      const response=await fetch(control+'/bound',{method:'POST',body:JSON.stringify({binding_id:id,tab_id:request.tabId}),signal:AbortSignal.timeout(10000)});
      if(!response.ok||!(await response.json()).allow){if(owner===candidate)owner=null;return {cancel:true};}
      return {};
    }catch{if(owner===candidate)owner=null;return {cancel:true};}
  }
  if(owner===null && request.type==='main_frame' && request.method==='GET' && request.tabId>=0){
    try{
      const url=new URL(request.url);
      if(url.href!==url.origin+'/'||!['http:','https:'].includes(url.protocol))return {cancel:true};
      const response=await fetch(control+'/restore',{method:'POST',body:JSON.stringify({url:request.url,tab_id:request.tabId}),signal:AbortSignal.timeout(10000)});
      const decision=await response.json();
      if(owner===null&&response.ok&&decision.allow===true)return {};
    }catch{}
    return {cancel:true};
  }
  if(owner===null||request.tabId!==owner.tab)return {cancel:true};
  const activeBinding=owner.id;
  let state=requests.get(request.requestId);
  if(!state){if(requests.size>=10000)return {cancel:true};state={redirect_count:0};requests.set(request.requestId,state);}
  let body_bytes=0;
  if(!['GET','HEAD'].includes(request.method)){
    const raw=request.requestBody?.raw;body_bytes=raw&&raw.every(p=>p.bytes)?raw.reduce((n,p)=>n+p.bytes.byteLength,0):-1;
  }
  const key=JSON.stringify([state.redirect_count,request.url,request.method,body_bytes]);
  // Firefox may repeat onBeforeRequest for proxy authentication without a new
  // target request. Share the decision for that same logical hop, not its next redirect.
  if(state.key===key)return state.decision;
  state.key=key;state.decision=(async()=>{try{
    const response=await fetch(control+'/check',{method:'POST',body:JSON.stringify({binding_id:activeBinding,url:request.url,method:request.method,type:request.type,redirect_count:state.redirect_count,body_bytes}),signal:AbortSignal.timeout(120000)});
    return {cancel:!response.ok||!(await response.json()).allow};
  }catch{return {cancel:true};}})();return state.decision;
},{urls:['<all_urls>']},['blocking','requestBody']);
browser.webRequest.onBeforeRedirect.addListener(request=>{const state=requests.get(request.requestId);if(state){state.redirect_count++;state.key=null;}},{urls:['<all_urls>']});
const clear=request=>requests.delete(request.requestId);browser.webRequest.onCompleted.addListener(clear,{urls:['<all_urls>']});browser.webRequest.onErrorOccurred.addListener(clear,{urls:['<all_urls>']});
fetch(control+'/ready',{method:'POST'}).catch(()=>{});`;
    await writeFile(join(this.addonDirectory,'background.js'),background,{mode:0o600});
  }
  // Creating and detaching a CDP session also send protocol commands. A
  // disconnect releases native sessions but Playwright may never settle the
  // corresponding promises. Cancellation alone must still join that work.
  private async command<T>(send: () => Promise<T>): Promise<T> {
    const { signal } = this.disconnected;
    checkAbort(signal);
    let disconnect!: () => void;
    let fallback: NodeJS.Immediate | undefined;
    try {
      const result = await new Promise<T>((resolve, reject) => {
        // Let an error already propagating through the promise chain win
        // over the disconnect notification from the same turn.
        disconnect = () => { fallback = setImmediate(() => reject(signal.reason)); };
        signal.addEventListener('abort', disconnect, { once: true });
        send().then(resolve, reject);
      });
      checkAbort(signal);
      return result;
    } finally {
      clearImmediate(fallback);
      signal.removeEventListener('abort', disconnect);
    }
  }
  private async detachSession(session: CDPSession, connected: () => boolean, probe?: Frame): Promise<void> {
    const failures: CleanupFailure[] = [];
    const disconnected = () => {
      if (this.disconnected.signal.aborted) return true;
      // An unreadable status still requires a detach attempt and a report.
      try { return !connected(); }
      catch (error) { failures.push({ resource: 'connection-status', error }); return false; }
    };
    if (disconnected()) return;
    try { await this.command(() => session.detach()); }
    catch (error) {
      // A disconnect can explain a native protocol error, never a failed write.
      if ((error instanceof CollectorError && error.code === 'STORAGE_ERROR') ||
          (!disconnected() && !(probe && closedProbe(error, probe))))
        failures.unshift({ resource: 'detach', error });
    }
    if (failures.length) throw decideCleanup(undefined, failures);
  }
  private async cancelPausedRequest(session: CDPSession, requestId: string, errorReason: 'Aborted' | 'BlockedByClient'): Promise<void> {
    try { await this.command(() => session.send('Fetch.failRequest', { requestId, errorReason })); }
    catch { /* A completed interception may no longer have a valid id. Keep the original failure. */ }
  }
  attach(browser: Browser, restore?: { origins: string[]; signal: AbortSignal }): Promise<void> {
    return this.initialization.run(async () => {
      checkAbort(this.stopped.signal);
      if(this.backend==='camoufox'){
        if(restore?.origins.length){
          checkAbort(restore.signal);
          if(this.restore || this.pageSignal) throw new Error('Unexpected storage initialization.');
          this.restore={pending:new Set(restore.origins.map(origin=>origin+'/')),signal:restore.signal};
        }
        return;
      }
      const disconnected = () => this.disconnected.abort(new CollectorError('BROWSER_CRASH', 'browser', 'Chromium disconnected.'));
      this.owner.defer('disconnect-listener', () => { browser.off?.('disconnected', disconnected); }, 45);
      browser.on?.('disconnected', disconnected);
      checkAbort(this.stopped.signal);
      checkAbort(this.disconnected.signal);
      const session=await this.cdp.acquire('session', () => this.command(() => browser.newBrowserCDPSession()), session => {
        if (this.session === session) this.session = undefined;
        return this.detachSession(session, () => browser.isConnected());
      }, 10);
      checkAbort(this.stopped.signal); this.session=session;
      const paused = (event: unknown) => {
        if (this.stopped.signal.aborted || this.disconnected.signal.aborted) return;
        const owner = this.pageSignal;
        this.callbacks.task('dispatch', () => this.dispatches.run(() => this.dispatchChromium(event, owner)));
      };
      this.cdp.defer('listener', () => { session.off('Fetch.requestPaused', paused); }, 0);
      session.on('Fetch.requestPaused', paused);
      checkAbort(this.stopped.signal);
      await this.command(() => session.send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]}));
      checkAbort(this.stopped.signal);
    });
  }
  // A site-isolated iframe has its own renderer. Its nested documents
  // need not appear in the top page's Page.frameAttached events. Check
  // the live subtree for this request only, without caching child IDs.
  private async nestedDocument(page: Page, id: string, signal: AbortSignal, removed: ReadonlySet<string>): Promise<FrameProof | undefined> {
    if (!id || typeof id !== 'string') return;
    // A chain can span several renderer sessions, in either discovery
    // order. Every link must lead back to the current page after detach.
    const known = new Map(this.ownedFrames);
    const links = new Map<string, { parent: string; frame: Frame }>();
    const revision = this.detachRevision;
    const connected = () => !page.isClosed() && !!page.context().browser()?.isConnected();
    for (const frame of page.frames()) {
      checkAbort(signal);
      if (frame.page() !== page || frame.isDetached() || !frame.parentFrame()) continue;
      let session: CDPSession;
      try { session = await this.command(() => page.context().newCDPSession(frame)); }
      catch (error) {
        // Same-process frames share the parent's session.
        if (error instanceof Error && !(error instanceof CollectorError) &&
            error.message.includes('This frame does not have a separate CDP session')) continue;
        if (closedProbe(error, frame) && connected()) continue;
        throw error;
      }
      let result;
      try {
        checkAbort(signal);
        result = await this.command(() => session.send('Page.getFrameTree'));
      } catch (error) {
        if (closedProbe(error, frame) && connected()) continue;
        throw error;
      } finally {
        await this.detachSession(session, connected, frame);
      }
      checkAbort(signal);
      if (!connected()) return;
      if (frame.isDetached()) continue;
      const { frameTree } = result;
      if (!frameTree.frame.parentId || frameTree.frame.id === this.mainFrame) continue;
      const stack = [frameTree];
      while (stack.length) {
        const node = stack.pop()!;
        const { id: childId, parentId } = node.frame;
        if (!childId || !parentId || childId === this.mainFrame) return;
        // An iframe can appear as a leaf in its parent's tree and as
        // the root of its own renderer. Inspect both sets of children.
        const previous = links.get(childId);
        if (previous && previous.parent !== parentId) return;
        if (known.has(childId) && known.get(childId)?.parent !== parentId) return;
        links.set(childId, { parent: parentId, frame });
        for (const child of node.childFrames ?? [])
          if (child.frame.parentId === node.frame.id) stack.push(child);
      }
      const seen = new Set<string>();
      let current = id;
      while (links.has(current)) {
        if (seen.has(current)) return;
        seen.add(current);
        current = links.get(current)!.parent;
      }
      const anchor = this.ownedFrames.get(current);
      if (!anchor) continue;
      if (known.has(current) && known.get(current) !== anchor) return;
      const valid = () => {
        if (page.isClosed() || removed.has(current) || this.ownedFrames.get(current) !== anchor) return false;
        for (const child of seen) {
          // The page's detach event can precede Playwright's isDetached().
          if (removed.has(child) || (known.has(child) && this.ownedFrames.get(child) !== known.get(child))) return false;
          const { frame, parent } = links.get(child)!;
          if (this.ownedFrames.has(child) && this.ownedFrames.get(child)?.parent !== parent) return false;
          if (frame.isDetached() || frame.page() !== page || !frame.parentFrame()) return false;
        }
        return true;
      };
      return { valid, path: [...seen, current], revision };
    }
  }
  private async documentCheck(page: Page, id: string, signal: AbortSignal, removed: ReadonlySet<string>): Promise<FrameCheck> {
    const denied = () => new CollectorError('POLICY_DENIED', 'browser_guard', 'Navigation is outside the owned page.');
    let proof = await this.nestedDocument(page, id, signal, removed);
    return () => {
      checkAbort(signal);
      if (!proof?.valid()) throw denied();
      // The page CDP session misses removals inside another renderer.
      // Playwright sees them, but its Frame objects carry no public CDP ID.
      // Re-read the path on a detach so losing a sibling alone is harmless.
      if (proof.revision !== this.detachRevision) {
        const previous = proof;
        return this.nestedDocument(page, id, signal, removed).then(next => {
          checkAbort(signal);
          if (!previous.valid() || !next?.valid() || next.revision !== this.detachRevision ||
              next.path.length !== previous.path.length || next.path.some((part, i) => part !== previous.path[i]))
            throw denied();
          proof = next;
        });
      }
    };
  }
  private async dispatchChromium(event:any, owner: AbortSignal | undefined):Promise<void>{
    const session=this.session;if(!session || this.disconnected.signal.aborted)return;
    if (!owner || owner.aborted) {
      await this.cancelPausedRequest(session, event.requestId, owner ? 'Aborted' : 'BlockedByClient');
      return;
    }
    let removed: Set<string> | undefined;
    this.pending.add(event.requestId);
    try{
      if(!this.page||!this.ownerSession)throw new CollectorError('POLICY_DENIED','browser_guard','No page owns this browser request.');
      const count=event.redirectedRequestId ? (this.redirects.get(event.redirectedRequestId)??0)+1 : 0;
      this.redirects.set(event.requestId,count);
      let main=false, checkFrame: FrameCheck | undefined;
      if(event.resourceType==='Document'){
        const id = event.frameId, attachment = this.ownedFrames.get(id);
        if (attachment) {
          checkFrame = () => {
            checkAbort(owner);
            if (this.ownedFrames.get(id) !== attachment)
              throw new CollectorError('POLICY_DENIED','browser_guard','Navigation is outside the owned page.');
          };
        } else {
          removed = new Set<string>();
          this.frameProbes.add(removed);
          checkFrame = await this.documentCheck(this.page, id, owner, removed);
        }
        const refresh = checkFrame();
        if (refresh) { await refresh; checkAbort(owner); }
        main=this.mainFrame===event.frameId;
      }
      const body=event.request.postDataEntries;
      const body_bytes=body?.every((part:any)=>typeof part.bytes==='string') ? body.reduce((n:number,part:any)=>n+Buffer.from(part.bytes,'base64').length,0) :
        typeof event.request.postData==='string' ? Buffer.byteLength(event.request.postData) : event.request.hasPostData ? -1 : 0;
      const decision = await this.authorize({...decisionSchema.parse({url:event.request.url,method:event.request.method,type:event.resourceType,redirect_count:count,body_bytes}),main_document:main}, checkFrame);
      checkAbort(owner);
      const refresh = checkFrame?.();
      if (refresh) { await refresh; checkAbort(owner); }
      if (!this.pending.delete(event.requestId)) return;
      if (decision === 'omit')
        await this.command(() => session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }));
      else await this.command(() => session.send('Fetch.continueRequest',{requestId:event.requestId}));
    }catch(error){
      // Unbind already took the old pending ids. A new page can use the same
      // id while an earlier authorization or protocol reply is still pending.
      const failure=error instanceof CollectorError?error:new CollectorError('POLICY_DENIED','browser_guard','Browser request guard could not validate a request.');
      if (owner === this.pageSignal && this.pending.delete(event.requestId))
        await this.cancelPausedRequest(session, event.requestId, owner.aborted ? 'Aborted' : 'BlockedByClient');
      if (owner === this.pageSignal && !owner.aborted) this.fail(failure);
      // A retired binding cannot report to the next page. Its callback
      // owner still needs to join a failed temporary session release.
      else if (failure !== owner.reason && (failure.code === 'STORAGE_ERROR' || failure.code === 'INTERNAL_ERROR')) throw failure;
    } finally {
      if (removed) this.frameProbes.delete(removed);
    }
  }
  bind(page: Page, signal: AbortSignal): Promise<void> {
    if (this.stopped.signal.aborted) return Promise.reject(abortError(this.stopped.signal));
    if (this.bindingStarting) return Promise.reject(new CollectorError('INTERNAL_ERROR', 'browser_guard', 'Another page binding is still starting.'));
    if(this.restore && !this.restore.signal.aborted) return Promise.reject(new CollectorError('INTERNAL_ERROR','browser_guard','Storage initialization still active.'));
    this.restore = undefined;
    this.bindingStarting = true;
    // Capture the old release and publish the new one before either operation
    // can run. An immediate unbind must cancel this handoff and join both sides.
    const previous = Promise.resolve().then(this.unbindOnce);
    const scope = new ResourceScope(), stop = new AbortController();
    const combined = AbortSignal.any([signal, this.stopped.signal, stop.signal]);
    scope.defer('stop', () => stop.abort(new CollectorError('CANCELLED', 'browser_guard', 'The page binding is closing.')), 0);
    scope.defer('previous-binding', () => previous, 1);
    const operation = this.initialization.run(async () => {
      await previous; checkAbort(combined);
      const cdp = new ResourceScope();
      let pending: string[] = [];
      scope.defer('clear-page', () => {
        this.pageSignal = undefined;
        this.frameProbes.clear();
        this.page=undefined;this.binding=undefined;this.mainFrame='';this.redirects.clear();this.ownedFrames.clear();
        pending=[...this.pending];this.pending.clear();
      }, 0);
      scope.defer('pending-dispatches', async () => {
        const session = this.session;
        if (session) await Promise.all(pending.map(id => this.cancelPausedRequest(session, id, 'Aborted')));
      }, 5);
      scope.child('page-cdp', cdp, 10);
      try { await this.bindPage(page, combined, cdp); checkAbort(combined); }
      catch (error) {
        if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error;
        checkAbort(combined);
        throw error;
      }
    });
    const done = () => { this.bindingStarting = false; };
    const settled = operation.then(done, done);
    // Detaching CDP can unblock setup. Join it only after the detach phase.
    scope.defer('binding-initialization', () => settled, 20);
    this.unbindOnce = onceAsync(async () => {
      const failure = decideCleanup(undefined, await scope.close()); if (failure) throw failure;
    });
    return operation;
  }
  private async bindPage(page:Page,signal:AbortSignal,owner:ResourceScope):Promise<void>{
    checkAbort(signal);this.redirects.clear();this.binding=undefined;this.page=page;
    this.pageSignal = signal;
    if(this.backend==='chromium'){
      const session=await owner.acquire('session', () => this.command(() => page.context().newCDPSession(page)), session => {
        if(this.ownerSession===session)this.ownerSession=undefined;
        return this.detachSession(session, () => !page.isClosed() && !!page.context().browser()?.isConnected());
      },10);
      checkAbort(signal); this.ownerSession=session;
      const invalidate = () => { if (!signal.aborted) this.detachRevision++; };
      owner.defer('playwright-frame-detached', () => { page.off?.('framedetached', invalidate); }, 0);
      page.on?.('framedetached', invalidate);
      const attach = (id: string, parent: string) => {
        if (!id || !this.ownedFrames.has(parent) || this.ownedFrames.has(id)) return false;
        this.ownedFrames.set(id, { parent });
        return true;
      };
      const remove = (frameId: string) => {
        for (const probe of this.frameProbes) probe.add(frameId);
        this.ownedFrames.delete(frameId);
        // A parent always enters before its children. A single pass in
        // insertion order drops all descendants even without child events.
        for (const [id, { parent }] of this.ownedFrames) if (parent && !this.ownedFrames.has(parent)) {
          this.ownedFrames.delete(id);
        }
      };
      // Events can arrive before the initial tree reply is consumed.
      // Replay in order so a stale snapshot cannot restore a removed subtree.
      let changes: Array<() => void> | undefined;
      const attached = ({frameId, parentFrameId}: {frameId: string; parentFrameId: string}) => {
        if (signal.aborted) return;
        if (changes) changes.push(() => attach(frameId, parentFrameId));
        else attach(frameId, parentFrameId);
      };
      const detached = ({frameId, reason}: {frameId: string; reason: string}) => {
        if (signal.aborted || reason === 'swap') return;
        if (changes) changes.push(() => remove(frameId));
        else remove(frameId);
      };
      owner.defer('frame-attached-listener',()=>{session.off('Page.frameAttached',attached);},0);
      session.on('Page.frameAttached',attached);
      owner.defer('frame-detached-listener',()=>{session.off('Page.frameDetached',detached);},0);
      session.on('Page.frameDetached',detached);
      checkAbort(signal);
      await this.command(() => session.send('Page.enable')); checkAbort(signal);
      changes = [];
      const {frameTree}=await this.command(() => session.send('Page.getFrameTree')); checkAbort(signal);
      this.mainFrame=frameTree.frame.id;
      this.ownedFrames.set(this.mainFrame, {});
      const trees = [frameTree];
      for (const tree of trees) {
        for (const child of tree.childFrames ?? []) {
          if (child.frame.parentId !== undefined && child.frame.parentId !== tree.frame.id) continue;
          if (attach(child.frame.id, tree.frame.id)) trees.push(child);
        }
      }
      for (const change of changes) change();
      changes = undefined;
      await this.command(() => session.send('Network.setCacheDisabled',{cacheDisabled:true}));checkAbort(signal);return;
    }
    let timeout:ReturnType<typeof setTimeout>|undefined;let aborted:()=>void=()=>{};
    try{
      const interrupted=new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new CollectorError('CAPABILITY_UNAVAILABLE','browser_guard','The local Camoufox request guard did not acknowledge this page.')),10000);
        aborted=()=>reject(abortError(signal));signal.addEventListener('abort',aborted,{once:true});if(signal.aborted)aborted();
      });
      await Promise.race([this.ready,interrupted]);checkAbort(signal);
      const id=randomBytes(16).toString('hex');let resolve!:()=>void;
      const ready=new Promise<void>(done=>{resolve=done;});
      const binding={id,url:this.controlUrl+'/bind/'+id,acknowledged:false,tabId:null as number|null,ready,resolve};this.binding=binding;
      // Extension listener registration can lag its startup fetch. An HTTP 200
      // for a bind probe is not evidence that the extension observed the page.
      // Probe only the private local endpoint until the owning extension acks.
      while(!binding.acknowledged){
        checkAbort(signal);
        await Promise.race([page.evaluate(async url=>{await fetch(url,{mode:'no-cors',cache:'no-store'});},binding.url),interrupted]);
        if(!binding.acknowledged)await Promise.race([binding.ready,delay(25),interrupted]);
      }
      checkAbort(signal);
    }catch(error){this.binding=undefined;throw error;}
    finally{clearTimeout(timeout);signal.removeEventListener('abort',aborted);}
  }
  unbind(): Promise<void> { return this.unbindOnce(); }
  async idle(): Promise<void> { await this.dispatches.drain(); }
  handle(req:http.IncomingMessage,res:http.ServerResponse):Promise<void>{
    if(this.stopped.signal.aborted){res.destroy();return Promise.resolve();}
    // Capture eligibility before queuing the callback. Reading a split body
    // can span attach(), an acknowledgement, cancellation or a new page.
    const restore = this.restore;
    const owner = this.binding && (this.binding.acknowledged || req.url === this.controlUrl + '/bound')
      ? this.pageSignal : undefined;
    const work=this.dispatches.run(()=>this.decide(req,res,owner,restore));
    this.callbacks.task('local-decision',()=>work);return work;
  }
  private async decide(req:http.IncomingMessage,res:http.ServerResponse,owner:AbortSignal|undefined,
    restore: Restoration | undefined):Promise<void>{
    res.setHeader('content-type','application/json');res.setHeader('cache-control','no-store');
    if(req.url===this.controlUrl+'/ready'&&req.method==='POST'){this.readyResolve();res.end('{}');return;}
    if(req.url===this.binding?.url&&req.method==='GET'){res.end('{}');return;}
    const storage=req.url===this.controlUrl+'/restore';
    const acknowledgement=req.url===this.controlUrl+'/bound';
    if((!storage&&!acknowledgement&&req.url!==this.controlUrl+'/check')||req.method!=='POST'){res.writeHead(403).end();return;}
    try{
      let length=0;const chunks:Buffer[]=[];
      for await(const chunk of req){length+=chunk.length;if(length>16384)throw new Error();chunks.push(chunk);}
      if(storage){
        if(!restore||restore!==this.restore||restore.signal.aborted||this.stopped.signal.aborted||owner||this.pageSignal){
          res.end('{"allow":false}');return;
        }
        const value=restoreSchema.parse(controlMessage(chunks));
        if((restore.tab!==undefined&&restore.tab!==value.tab_id)||!restore.pending.delete(value.url)){
          res.end('{"allow":false}');return;
        }
        restore.tab=value.tab_id;
        res.end('{"allow":true}');return;
      }
      if (!owner || owner.aborted || owner !== this.pageSignal) { res.end('{"allow":false}'); return; }
      const body=controlMessage(chunks);
      if(acknowledgement){
        const value=acknowledgementSchema.parse(body),binding=this.binding;
        if(!this.page||!binding||value.binding_id!==binding.id||binding.tabId!==null&&binding.tabId!==value.tab_id){res.end('{"allow":false}');return;}
        binding.tabId=value.tab_id;binding.acknowledged=true;binding.resolve();res.end('{"allow":true}');return;
      }
      // Delayed decisions from a closed/previous page cannot spend a new page's
      // budget or fail its run. Check ownership before validating the payload.
      if(!this.page||!this.binding?.acknowledged||bindingSchema.parse(body).binding_id!==this.binding.id){
        res.end('{"allow":false}');return;
      }
      const {binding_id,...value}=checkSchema.parse(body);
      const decision = await this.authorize({...value,main_document:value.type==='main_frame'});
      res.end(owner.aborted || decision === 'omit' ? '{"allow":false}' : '{"allow":true}');
    }catch(error){
      if(owner&&!owner.aborted&&!acknowledgement&&!storage)this.fail(error instanceof CollectorError?error:new CollectorError('POLICY_DENIED','browser_guard','The local request guard rejected an invalid decision request.'));
      res.end('{"allow":false}');
    }
  }
  close(): Promise<void> { return this.finish(); }
}
