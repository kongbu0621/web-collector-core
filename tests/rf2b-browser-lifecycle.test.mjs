import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {BrowserBackend} from '../dist/backends/browser.js';
import {BrowserRequestGate} from '../dist/backends/request-gate.js';
import {launchBrowser} from '../dist/backends/browser-launch.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {validateConfig} from '../dist/index.js';
import {source} from './fixture.mjs';
const deferred=()=>Promise.withResolvers();
const files={backend:'chromium',build:'chromium-headless',version:'fixture',executable:'/fixture',directory:'/fixture'};
async function setup(t,stage,action){
 const root=await mkdtemp(join(tmpdir(),'rf2b-owner-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const counts={browser:0,context:0,proxy:0,session:0,unbind:0,gate:0};let connected=true;
 const context=Object.assign(new EventEmitter(),{close:async()=>{counts.context++;context.emit('close');},isClosed:()=>counts.context>0,pages:()=>[],routeWebSocket:async()=>{},unrouteAll:async()=>{}});
 const browser={version:()=>files.version,isConnected:()=>connected,newContext:async()=>context,close:async()=>{counts.browser++;connected=false;}};
 const backend=new BrowserBackend(validateConfig(source({mode:'browser',session_ref:'fixture',respect_robots_txt:false,limits:{browser_timeout_ms:30000}})),files,{ensureRobots:async()=>{},pace:async()=>{}},root);
 const generation=backend.generation;
 Object.assign(generation.gate,{prepare:async()=>{},attach:async()=>{},unbind:async()=>{counts.unbind++;},close:async()=>{counts.gate++;},idle:async()=>{}});
 Object.assign(generation.proxy,{url:'http://collector:fixture@127.0.0.1:1',start:async()=>{},close:async()=>{counts.proxy++;}});
 Object.assign(generation.session,{open:async()=>{},close:async()=>{counts.session++;}});
 const launch=chromium.launch;chromium.launch=async()=>browser;t.after(()=>{chromium.launch=launch;});
 const methods={prepare:[generation.gate,'prepare'],session:[generation.session,'open'],proxy:[generation.proxy,'start'],launch:[chromium,'launch'],attach:[generation.gate,'attach'],context:[browser,'newContext']};
 if(stage){const [object,key]=methods[stage];const original=object[key];object[key]=async(...args)=>{await action();return original.apply(object,args);};}
 t.after(()=>backend.close().catch(()=>{}));return {backend,generation,browser,context,counts};
}
for(const stage of ['prepare','session','proxy','launch','attach','context'])test('RF2b close joins late browser startup at '+stage,{timeout:5000},async t=>{
 const entered=deferred(),release=deferred();const {backend,browser,counts}=await setup(t,stage,async()=>{entered.resolve();await release.promise;});
 const work=backend.fetch('http://127.0.0.1/',new AbortController().signal);const outcome=work.catch(e=>e);await entered.promise;
 // A context/CDP creation can depend on browser interruption to return.
 if(['attach','context'].includes(stage)){const close=browser.close;browser.close=async()=>{await close();release.resolve();};}
 let ended=false;const close=backend.close();assert.equal(backend.close(),close);void close.then(()=>{ended=true;});
 await assert.rejects(backend.fetch('http://127.0.0.1/',new AbortController().signal),{code:'CANCELLED'});
 await Promise.resolve();assert.equal(ended,false);release.resolve();await close;
 assert.equal((await outcome).code,'CANCELLED');assert.equal(counts.proxy,1);assert.equal(counts.session,1);assert.equal(counts.gate,1);
 assert.equal(counts.browser,['launch','attach','context'].includes(stage)?1:0);assert.equal(counts.context,stage==='context'?1:0);
 await assert.rejects(backend.fetch('http://127.0.0.1/',new AbortController().signal),{code:'CANCELLED'});
});
test('RF2b browser interruption precedes a binding that depends on browser close',{timeout:5000},async t=>{
 const {backend,browser,generation,counts}=await setup(t);await backend.start(new AbortController().signal);
 const disconnected=deferred();const close=browser.close;browser.close=async()=>{await close();disconnected.resolve();};
 generation.gate.unbind=async()=>{await disconnected.promise;};await backend.close();assert.equal(counts.browser,1);assert.equal(counts.context,1);
});
for(const [message,code] of [['generic operation','NETWORK_ERROR'],['TLS certificate invalid','TLS_ERROR'],['operation timeout','TIMEOUT']])test('RF2b startup classifies before browser cleanup: '+code,async t=>{
 const {backend,counts}=await setup(t,'attach',async()=>{throw new Error(message);});
 await assert.rejects(backend.fetch('http://127.0.0.1/',new AbortController().signal),{code});await backend.close();assert.equal(counts.browser,1);
});
test('RF2b startup storage failure retains priority over concurrent cancellation',async t=>{
 const stop=new AbortController();const {backend}=await setup(t,'attach',async()=>{stop.abort();throw new CollectorError('STORAGE_ERROR','fixture','failed');});
 await assert.rejects(backend.fetch('http://127.0.0.1/',stop.signal),{code:'STORAGE_ERROR'});
});
test('RF2b popup cleanup is observed and joined after browser closes',async t=>{
 const {backend,context,counts}=await setup(t);await backend.start(new AbortController().signal);
 const release=deferred();let callbacks=0;context.pages=()=>[{},{}];context.emit('page',{close:async()=>{callbacks++;await release.promise;throw new Error('popup close');}});
 let ended=false;const close=backend.close();const outcome=close.catch(e=>{ended=true;return e;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(ended,false);assert.equal(counts.browser,1);
 release.resolve();assert.equal((await outcome).code,'INTERNAL_ERROR');assert.equal(callbacks,1);assert.equal(counts.proxy,1);assert.equal(counts.session,1);assert.equal(context.listenerCount('page'),0);
 assert.equal(backend.close(),close);
});
for(const stage of ['version-throws','version-mismatch','abort','close-fails'])test('RF2b launch owns post-create failure: '+stage,async t=>{
 const original=chromium.launch;t.after(()=>{chromium.launch=original;});let closes=0;const stop=new AbortController();
 chromium.launch=async()=>{if(stage==='abort')stop.abort();return {version:()=>{if(stage==='version-throws')throw new Error('version failure');return 'wrong';},close:async()=>{closes++;if(stage==='close-fails')throw new Error('close failure');}};};
 await assert.rejects(launchBrowser(files,true,stop.signal),e=>{assert.equal(e.code,stage==='abort'?'CANCELLED':'CAPABILITY_UNAVAILABLE');if(stage==='close-fails')assert.ok(e.cause);return true;});assert.equal(closes,1);
});
test('RF2b launch transfers successful browser without closing it',async t=>{
 const original=chromium.launch;t.after(()=>{chromium.launch=original;});let closes=0;
 const browser={version:()=>files.version,close:async()=>{closes++;}};chromium.launch=async()=>browser;
 assert.equal((await launchBrowser(files,true,new AbortController().signal)).browser,browser);assert.equal(closes,0);await browser.close();assert.equal(closes,1);
});
function cdp(){return Object.assign(new EventEmitter(),{detach:async()=>{},send:async method=>method==='Page.getFrameTree'?{frameTree:{frame:{id:'root'}}}:{}});}
for(const stage of ['browser','page'])test('RF2b gate joins late '+stage+' CDP acquisition',{timeout:5000},async()=>{
 const gate=new BrowserRequestGate('chromium',async()=>{},()=>{}),entered=deferred(),release=deferred(),session=cdp();let detached=0;session.detach=async()=>{detached++;};
 const acquire=async()=>{entered.resolve();return release.promise;};
 const work=stage==='browser'?gate.attach({newBrowserCDPSession:acquire,isConnected:()=>true}):gate.bind({context:()=>({newCDPSession:acquire,browser:()=>({isConnected:()=>true})}),isClosed:()=>false},new AbortController().signal);
 const outcome=work.catch(e=>e);await entered.promise;let ended=false;
 const close=gate.close();assert.equal(gate.close(),close);void close.then(()=>{ended=true;});await Promise.resolve();assert.equal(ended,false);
 release.resolve(session);await close;assert.ok(await outcome instanceof Error);assert.equal(detached,1);assert.equal(session.eventNames().length,0);
});
test('RF2b failed CDP detach is retained while other owners close',async()=>{
 const gate=new BrowserRequestGate('chromium',async()=>{},()=>{}),session=cdp();let detached=0;
 session.detach=async()=>{detached++;throw new Error('detach');};await gate.attach({newBrowserCDPSession:async()=>session,isConnected:()=>true});
 const close=gate.close();await assert.rejects(close,{code:'INTERNAL_ERROR'});assert.equal(gate.close(),close);assert.equal(detached,1);assert.equal(session.eventNames().length,0);
});
test('RF2b page finalization joins interruption before starting binding release',{timeout:5000},async t=>{
 const {backend,browser,context,generation}=await setup(t),stop=new AbortController(),observed=[];
 const close=browser.close;browser.close=async()=>{await new Promise(r=>setImmediate(r));await close();};
 const page=Object.assign(new EventEmitter(),{close:async()=>{},goto:async()=>{throw new Error('page interrupted');}});
 context.newPage=async()=>page;generation.gate.bind=async()=>{stop.abort();};generation.gate.unbind=async()=>{observed.push(browser.isConnected());};
 await assert.rejects(backend.fetch('http://127.0.0.1/',stop.signal),{code:'CANCELLED'});
 assert.ok(observed.length>0);assert.ok(observed.every(connected=>!connected));await backend.close();
});
test('RF2b disconnected browser owns released page CDP even before page close notification',async()=>{
 const gate=new BrowserRequestGate('chromium',async()=>{},()=>{}),session=cdp();let connected=true,detached=0;
 session.detach=async()=>{detached++;};
 await gate.bind({context:()=>({newCDPSession:async()=>session,browser:()=>({isConnected:()=>connected})}),isClosed:()=>false},new AbortController().signal);
 connected=false;await gate.unbind();await gate.close();assert.equal(detached,0);assert.equal(session.eventNames().length,0);
});

// Keep the real generation and session store. Replace only the browser and
// its protocol bindings so restart coverage also runs without browser builds.
async function restartFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'rf2b-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = validateConfig(source({ mode: 'browser', respect_robots_txt: false,
    ...(options.persistent ? { session_ref: 'fixture' } : {}) }));
  const contexts = [], origin = 'http://127.0.0.1';
  const state = {
    cookies: [{ name: 'fixture', value: 'saved', domain: '127.0.0.1', path: '/' }],
    origins: [{ origin, localStorage: [{ name: 'color', value: 'blue' }] }],
  };
  t.mock.method(BrowserRequestGate.prototype, 'attach', async () => {});
  t.mock.method(BrowserRequestGate.prototype, 'bind', async () => {});
  t.mock.method(chromium, 'launch', async () => {
    let connected = true;
    return {
      version: () => files.version, isConnected: () => connected, close: async () => { connected = false; },
      newContext: async ({ storageState }) => {
        const context = Object.assign(new EventEmitter(), {
          initial: storageState, pagesOpened: 0, routes: 0, closed: false,
          isClosed: () => context.closed,
          close: async () => { context.closed = true; context.emit('close'); },
          routeWebSocket: async () => {
            context.routes++;
            if (contexts.length === 1 && options.cut === 'route') await context.close();
            if (contexts.length === 1 && options.cut === 'reject') {
              await context.close();
              throw new Error('Route registration interrupted');
            }
            if (contexts.length === 1 && options.cut === 'disconnect') connected = false;
          },
          unrouteAll: async () => {}, cookies: async () => state.cookies,
          newPage: async () => {
            context.pagesOpened++;
            if (context.closed || !connected) throw new Error('Unavailable context');
            return Object.assign(new EventEmitter(), {
              url: () => origin + '/page', goto: async () => {}, close: async () => {},
              content: async () => '<h1>Fixture</h1>',
              frames: () => [{ url: () => origin, evaluate: async () => state.origins[0] }],
            });
          },
        });
        contexts.push(context);
        if (contexts.length === 1 && options.cut === 'acquire') await context.close();
        return context;
      },
    };
  });
  const create = () => {
    const backend = new BrowserBackend(config, files, { ensureRobots: async () => {} }, root);
    t.after(() => backend.close());
    return backend;
  };
  const fetch = backend => backend.fetch(origin + '/page', t.signal);
  return { create, fetch, contexts, state, root };
}

for (const persistent of [false, true]) for (const cut of ['browser', 'context', 'closing']) {
  test('RF2b restart after ' + cut + ' with ' + (persistent ? 'disk' : 'memory') + ' state', async t => {
    const { create, fetch, contexts, state, root } = await restartFixture(t, { persistent });
    const backend = create();
    await fetch(backend);
    assert.equal(contexts[0].initial, undefined);
    const first = backend.generation;
    if (cut === 'browser') await first.browser.close();
    else if (cut === 'context') await first.context.close();
    else first.context.closed = true; // close event has not arrived yet
    await fetch(backend);
    assert.notEqual(backend.generation, first);
    assert.equal(contexts[0].pagesOpened, 1);
    assert.deepEqual(contexts[0].eventNames(), []);
    assert.deepEqual(contexts[1].initial, state);
    await backend.close();
    if (!persistent) assert.deepEqual(await readdir(root), []);
    const other = create();
    await fetch(other);
    assert.deepEqual(contexts[2].initial, persistent ? state : undefined);
  });
}

for (const cut of ['acquire', 'route', 'reject', 'disconnect']) {
  test('RF2b refuses a context lost during ' + cut + ' and restarts next page', async t => {
    const { create, fetch, contexts } = await restartFixture(t, { cut });
    const backend = create();
    const first = backend.generation;
    await assert.rejects(fetch(backend), { code: 'BROWSER_CRASH' });
    assert.equal(first.usable, false);
    assert.equal(contexts[0].routes, cut === 'acquire' ? 0 : 1);
    assert.equal(contexts[0].pagesOpened, 0);
    assert.deepEqual(contexts[0].eventNames(), []);
    assert.equal((await fetch(backend)).status, 200);
    assert.notEqual(backend.generation, first);
    assert.equal(contexts[1].pagesOpened, 1);
  });
}
