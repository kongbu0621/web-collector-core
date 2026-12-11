import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type http from 'node:http';
import type { Browser, Page, CDPSession } from 'playwright';
import { z } from 'zod';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';

const decisionSchema = z.strictObject({url:z.string().max(8192), method:z.string().max(20), type:z.string().max(40),
  redirect_count:z.number().int().min(0).max(10000), body_bytes:z.number().int().min(-1).max(2147483647)});
export type BrowserDispatch = z.infer<typeof decisionSchema> & {main_document:boolean};
export interface LocalProxyHandler { accepts(url:string):boolean; handle(req:http.IncomingMessage,res:http.ServerResponse):Promise<void> }

// Browser-native pause points. TLS remains end-to-end; no response refetch or local CA.
export class BrowserRequestGate implements LocalProxyHandler {
  readonly controlUrl = 'http://collector-guard.invalid/' + randomBytes(32).toString('hex');
  addonDirectory?: string;
  private session?: CDPSession;
  private ownerSession?: CDPSession;
  private page?: Page;
  private mainFrame = '';
  private readonly ownedFrames=new Set<string>();
  private readonly pending=new Set<string>();
  private unbinding?:Promise<void>;
  private readonly tasks=new Set<Promise<void>>();
  private readonly redirects = new Map<string,number>();
  private readyResolve!: () => void;
  private readonly ready = new Promise<void>(resolve => {this.readyResolve=resolve;});
  constructor(private readonly backend:'chromium'|'camoufox',
    private readonly authorize:(request:BrowserDispatch)=>Promise<void>,
    private readonly fail:(error:CollectorError)=>void) {}
  accepts(url:string):boolean{return url === this.controlUrl+'/ready' || url === this.controlUrl+'/bind' || url === this.controlUrl+'/check';}
  async prepare():Promise<void>{
    if(this.backend!=='camoufox')return;
    this.addonDirectory=await mkdtemp(join(tmpdir(),'web-collector-gate-'));
    await writeFile(join(this.addonDirectory,'manifest.json'),JSON.stringify({manifest_version:2,name:'Web Collector local request guard',version:'1.0.0',
      permissions:['webRequest','webRequestBlocking','<all_urls>'],background:{scripts:['background.js']},
      browser_specific_settings:{gecko:{id:'web-collector-guard@local.invalid'}},incognito:'spanning'}),{mode:0o600});
    const background=`const control=${JSON.stringify(this.controlUrl)};let owner=null;const requests=new Map();
const internal=url=>['/ready','/bind','/check'].some(path=>url===control+path);
browser.webRequest.onBeforeRequest.addListener(async request=>{
  if(internal(request.url)){
    if(request.url===control+'/bind'&&request.tabId>=0){owner=request.tabId;requests.clear();}
    return {};
  }
  if(owner===null||request.tabId!==owner)return {cancel:true};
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
    const response=await fetch(control+'/check',{method:'POST',body:JSON.stringify({url:request.url,method:request.method,type:request.type,redirect_count:state.redirect_count,body_bytes}),signal:AbortSignal.timeout(120000)});
    return {cancel:!response.ok||!(await response.json()).allow};
  }catch{return {cancel:true};}})();return state.decision;
},{urls:['<all_urls>']},['blocking','requestBody']);
browser.webRequest.onBeforeRedirect.addListener(request=>{const state=requests.get(request.requestId);if(state){state.redirect_count++;state.key=null;}},{urls:['<all_urls>']});
const clear=request=>requests.delete(request.requestId);browser.webRequest.onCompleted.addListener(clear,{urls:['<all_urls>']});browser.webRequest.onErrorOccurred.addListener(clear,{urls:['<all_urls>']});
fetch(control+'/ready',{method:'POST'}).catch(()=>{});`;
    await writeFile(join(this.addonDirectory,'background.js'),background,{mode:0o600});
  }
  async attach(browser:Browser):Promise<void>{
    if(this.backend!=='chromium')return;
    const session=await browser.newBrowserCDPSession();this.session=session;
    session.on('Fetch.requestPaused', event=>{const task=this.dispatchChromium(event);this.tasks.add(task);void task.finally(()=>this.tasks.delete(task));});
    await session.send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  }
  private async dispatchChromium(event:any):Promise<void>{
    const session=this.session;if(!session)return;this.pending.add(event.requestId);
    try{
      if(!this.page||!this.ownerSession)throw new CollectorError('POLICY_DENIED','browser_guard','No page owns this browser request.');
      const count=event.redirectedRequestId ? (this.redirects.get(event.redirectedRequestId)??0)+1 : 0;
      this.redirects.set(event.requestId,count);
      let main=false;
      if(event.resourceType==='Document'){
        if(!this.ownedFrames.has(event.frameId))throw new CollectorError('POLICY_DENIED','browser_guard','Navigation is outside the owned page.');
        main=this.mainFrame===event.frameId;
      }
      const body=event.request.postDataEntries;
      const body_bytes=body?.every((part:any)=>typeof part.bytes==='string') ? body.reduce((n:number,part:any)=>n+Buffer.from(part.bytes,'base64').length,0) :
        typeof event.request.postData==='string' ? Buffer.byteLength(event.request.postData) : event.request.hasPostData ? -1 : 0;
      await this.authorize({...decisionSchema.parse({url:event.request.url,method:event.request.method,type:event.resourceType,redirect_count:count,body_bytes}),main_document:main});
      if(this.pending.delete(event.requestId))await session.send('Fetch.continueRequest',{requestId:event.requestId});
    }catch(error){
      const failure=error instanceof CollectorError?error:new CollectorError('POLICY_DENIED','browser_guard','Browser request guard could not validate a request.');
      if(this.pending.delete(event.requestId))await session.send('Fetch.failRequest',{requestId:event.requestId,errorReason:'BlockedByClient'}).catch(()=>{});
      if(this.page)this.fail(failure);
    }finally{this.pending.delete(event.requestId);}
  }
  async bind(page:Page,signal:AbortSignal):Promise<void>{
    checkAbort(signal);this.unbinding=undefined;this.redirects.clear();this.page=page;
    if(this.backend==='chromium'){
      this.ownerSession=await page.context().newCDPSession(page);
      this.ownerSession.on('Page.frameAttached',event=>{if(this.ownedFrames.has(event.parentFrameId))this.ownedFrames.add(event.frameId);});
      this.ownerSession.on('Page.frameDetached',event=>{if(event.reason!=='swap')this.ownedFrames.delete(event.frameId);});
      await this.ownerSession.send('Page.enable');
      const {frameTree}=await this.ownerSession.send('Page.getFrameTree');this.mainFrame=frameTree.frame.id;
      const remember=(tree:any)=>{this.ownedFrames.add(tree.frame.id);for(const child of tree.childFrames??[])remember(child);};remember(frameTree);
      await this.ownerSession.send('Network.setCacheDisabled',{cacheDisabled:true});return;
    }
    let timeout:ReturnType<typeof setTimeout>|undefined;let aborted:()=>void=()=>{};
    try{
      await Promise.race([this.ready,new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new CollectorError('CAPABILITY_UNAVAILABLE','browser_guard','The local Camoufox request guard did not become ready.')),10000);
        aborted=()=>reject(abortError(signal));signal.addEventListener('abort',aborted,{once:true});if(signal.aborted)aborted();
      })]);
      checkAbort(signal);
      await page.evaluate(async url=>{await fetch(url,{mode:'no-cors'});},this.controlUrl+'/bind');
      checkAbort(signal);
    }finally{clearTimeout(timeout);signal.removeEventListener('abort',aborted);}
  }
  unbind():Promise<void>{
    this.unbinding??=(async()=>{
      this.page=undefined;this.redirects.clear();this.ownedFrames.clear();
      const ids=[...this.pending];this.pending.clear();
      if(this.session)await Promise.allSettled(ids.map(requestId=>this.session!.send('Fetch.failRequest',{requestId,errorReason:'Aborted'})));
      const owner=this.ownerSession;this.ownerSession=undefined;await owner?.detach().catch(()=>{});
    })();return this.unbinding;
  }
  async idle():Promise<void>{while(this.tasks.size)await Promise.allSettled([...this.tasks]);}
  async handle(req:http.IncomingMessage,res:http.ServerResponse):Promise<void>{
    const work=this.decide(req,res);this.tasks.add(work);try{await work;}finally{this.tasks.delete(work);}
  }
  private async decide(req:http.IncomingMessage,res:http.ServerResponse):Promise<void>{
    res.setHeader('content-type','application/json');res.setHeader('cache-control','no-store');
    if(req.url===this.controlUrl+'/ready'&&req.method==='POST'){this.readyResolve();res.end('{}');return;}
    if(req.url===this.controlUrl+'/bind'&&req.method==='GET'){res.end('{}');return;}
    if(req.url!==this.controlUrl+'/check'||req.method!=='POST'){res.writeHead(403).end();return;}
    try{
      let length=0;const chunks:Buffer[]=[];
      for await(const chunk of req){length+=chunk.length;if(length>16384)throw new Error();chunks.push(chunk);}
      const value=decisionSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if(!this.page)throw new CollectorError('POLICY_DENIED','browser_guard','No page owns this browser request.');
      await this.authorize({...value,main_document:value.type==='main_frame'});
      res.end('{"allow":true}');
    }catch(error){
      if(this.page)this.fail(error instanceof CollectorError?error:new CollectorError('POLICY_DENIED','browser_guard','The local request guard rejected an invalid decision request.'));
      res.end('{"allow":false}');
    }
  }
  async close():Promise<void>{
    await this.unbind();this.session=undefined;
    if(this.addonDirectory){await rm(this.addonDirectory,{recursive:true,force:true});this.addonDirectory=undefined;}
  }
}
