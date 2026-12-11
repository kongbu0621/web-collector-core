import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {setImmediate as tick, setTimeout as sleep} from 'node:timers/promises';
import http from 'node:http';
import {ImpitBackend} from '../dist/backends/impit.js';
import {HttpExchange} from '../dist/backends/http-exchange.js';
import {validateConfig} from '../dist/index.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {discoverySource} from './discovery-fixture.mjs';
const url='http://127.0.0.1/item';
const config=(limits={})=>validateConfig(discoverySource({respect_robots_txt:false,limits:{min_interval_ms:0,http_timeout_ms:2000,...limits}}));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const stop=code=>new CollectorError(code,'fixture','Classified fixture error.');
function response({status=200,headers={},chunks=[Buffer.from('ok')],readError,cancelError,unlockError}={}){
  let i=0;const log=[];
  const reader={read:async()=>{log.push('read');if(readError)throw readError;return i<chunks.length?{done:false,value:chunks[i++]}:{done:true};},cancel:async()=>{log.push('reader.cancel');if(cancelError)throw cancelError;},releaseLock:()=>{log.push('unlock');if(unlockError)throw unlockError;}};
  const body={getReader:()=>{log.push('reader');return reader;},cancel:async()=>{log.push('body.cancel');if(cancelError)throw cancelError;}};
  return {value:{status,headers:new Headers({'content-type':'text/plain',...headers}),body},log,reader,body};
}
async function fake(t,options={}){
  const b=new ImpitBackend(config(options.limits),options.jar,undefined,options.pace);
  b.proxy.start=async()=>{};b.proxy.close=async()=>{};
  await b.start();t.after(()=>b.close());return b;
}

test('HTTP startup and close share completion; stopped backend admits no new work',async()=>{
  const b=new ImpitBackend(config()),entered=deferred(),release=deferred();let starts=0,closes=0;
  b.proxy.start=async()=>{starts++;entered.resolve();await release.promise;};
  b.proxy.close=async()=>{closes++;release.resolve();};
  const first=b.start();assert.equal(b.start(),first);await entered.promise;
  const failure=assert.rejects(first,{code:'CANCELLED'}),close=b.close();assert.equal(b.close(),close);
  await Promise.all([close,failure]);assert.equal(starts,1);assert.equal(closes,1);assert.equal(b.client,undefined);
  for(const op of [()=>b.start(),()=>b.fetch(url,new AbortController().signal),()=>b.pace(new URL(url),new AbortController().signal),()=>b.ensureRobots(new URL(url),new AbortController().signal)])await assert.rejects(op,{code:'CANCELLED'});
});
test('HTTP close interrupts pacing and joins its operation',async()=>{
  const b=new ImpitBackend(config({min_interval_ms:60000}));b.proxy.close=async()=>{};
  await b.pace(new URL(url),new AbortController().signal);
  const pending=b.pace(new URL(url),new AbortController().signal),rejected=assert.rejects(pending,{code:'CANCELLED'});
  await tick();await b.close();await rejected;assert.equal(b.operations.size,0);
});
test('HTTP response ownership covers proxy, pacing-state and cookie failures before reader acquisition',async t=>{
  for(const where of ['proxy','pace','cookie']){
    const r=response({headers:{'set-cookie':'a=b'}});let sets=0;
    const b=await fake(t,{pace:{get:()=>0,set:()=>{if(++sets===2&&where==='pace')throw stop('STORAGE_ERROR');}},jar:{getCookieString:async()=>'',setCookie:async()=>{if(where==='cookie')throw stop('STORAGE_ERROR');}}});
    b.client={fetch:async()=>{if(where==='proxy')b.proxy.last_error=stop('POLICY_DENIED');return r.value;}};
    await assert.rejects(b.fetch(url,new AbortController().signal,false),{code:where==='proxy'?'POLICY_DENIED':'STORAGE_ERROR'});
    assert.deepEqual(r.log,['body.cancel'],where);
  }
});
test('HTTP reader errors and byte caps survive cleanup failure; every cleanup still attempted',async t=>{
  for(const code of ['CONTENT_TOO_LARGE','STORAGE_ERROR','NETWORK_ERROR']){
    const r=response({chunks:[Buffer.from('1234')],readError:code==='STORAGE_ERROR'?stop(code):code==='NETWORK_ERROR'?new Error('secret-read'):undefined,cancelError:new Error('secret-cancel'),unlockError:new Error('secret-unlock')});
    const b=await fake(t);b.client={fetch:async()=>r.value};
    const error=await b.fetch(url,new AbortController().signal,false,2).catch(e=>e);
    assert.equal(error.code,code);assert.ok(error.cause instanceof AggregateError);assert.ok(!String(error.cause.errors.map(e=>e.message)).includes('secret'));
    assert.deepEqual(r.log.slice(-2),['reader.cancel','unlock']);
  }
});
test('HTTP storage failure dominates a concurrent stop and response cancellation failure',async t=>{
  for(const reason of ['CANCELLED','PAUSED']){
    const controller=new AbortController(),r=response({headers:{'set-cookie':'a=b'},cancelError:new Error('secret')});
    const b=await fake(t,{jar:{getCookieString:async()=>'',setCookie:async()=>{controller.abort(stop(reason));throw stop('STORAGE_ERROR');}}});b.client={fetch:async()=>r.value};
    await assert.rejects(b.fetch(url,controller.signal,false),{code:'STORAGE_ERROR'});assert.deepEqual(r.log,['body.cancel']);
  }
});
test('HTTP successful EOF unlocks once; decoding failure does not recancel a consumed stream',async t=>{
  for(const bad of [false,true]){
    const r=response({chunks:[bad?new Uint8Array([255]):Buffer.from('ok')]});const b=await fake(t);b.client={fetch:async()=>r.value};
    if(bad)await assert.rejects(b.fetch(url,new AbortController().signal,false),{code:'PARSE_ERROR'});
    else assert.equal((await b.fetch(url,new AbortController().signal,false)).text,'ok');
    assert.deepEqual(r.log,['reader','read','read','unlock']);
  }
});
test('HTTP body getter or reader acquisition failure still attempts response cancellation',async t=>{
  for(const at of ['body','reader']){
    const r=response(),b=await fake(t);let gets=0;
    if(at==='body')Object.defineProperty(r.value,'body',{get(){if(++gets===1)throw new Error('secret-body');return r.body;}});
    else r.body.getReader=()=>{throw new Error('secret-reader');};
    b.client={fetch:async()=>r.value};await assert.rejects(b.fetch(url,new AbortController().signal,false),{code:'NETWORK_ERROR'});assert.deepEqual(r.log,['body.cancel']);
  }
});
test('HTTP redirect cancellation finishes before next dispatch and failed cancellation prevents continuation',async t=>{
  for(const bad of [false,true]){
    const r=response({status:302,headers:{location:'/next'},cancelError:bad?new Error('secret'):undefined}),next=response(),b=await fake(t);let calls=0;
    b.client={fetch:async()=>{if(++calls===1)return r.value;assert.deepEqual(r.log,['body.cancel']);return next.value;}};
    if(bad)await assert.rejects(b.fetch(url,new AbortController().signal,false),{code:'INTERNAL_ERROR'});
    else assert.equal((await b.fetch(url,new AbortController().signal,false)).url,'http://127.0.0.1/next');
    assert.equal(calls,bad?1:2);assert.deepEqual(r.log,['body.cancel']);
  }
});
test('HTTP malformed and out-of-scope redirects release response body',async t=>{
  for(const [headers,code] of [[{},'CONTENT_INVALID'],[{location:'http://example.invalid/'},'POLICY_DENIED']]){
    const r=response({status:302,headers}),b=await fake(t);b.client={fetch:async()=>r.value};await assert.rejects(b.fetch(url,new AbortController().signal,false),{code});assert.deepEqual(r.log,['body.cancel']);
  }
});
test('HTTP close waits for late response cancellation rather than abandoning acquisition',async t=>{
  const b=await fake(t),arrived=deferred(),late=deferred(),cancel=deferred(),r=response();let done=false;
  r.body.cancel=async()=>{r.log.push('body.cancel');await cancel.promise;};
  b.client={fetch:async()=>{arrived.resolve();return late.promise;}};
  const fetch=b.fetch(url,new AbortController().signal,false),rejected=assert.rejects(fetch,{code:'CANCELLED'});await arrived.promise;
  const close=b.close().then(()=>{done=true;});await tick();assert.equal(done,false);
  late.resolve(r.value);await tick();assert.deepEqual(r.log,['body.cancel']);assert.equal(done,false);
  cancel.resolve();await Promise.all([close,rejected]);assert.equal(b.operations.size,0);
});
test('HTTP exchange interruption cancels before joining pending read and releases lock last',async()=>{
  const controller=new AbortController(),exchange=new HttpExchange(controller.signal),r=response(),reading=deferred(),read=deferred(),cancel=deferred();
  r.reader.read=()=>{r.log.push('read');reading.resolve();return read.promise;};
  r.reader.cancel=async()=>{r.log.push('reader.cancel');read.resolve({done:true});await cancel.promise;};
  await exchange.receive(async()=>r.value);const pending=exchange.read(r.value,100),rejected=assert.rejects(pending,{code:'CANCELLED'});await reading.promise;
  controller.abort();const close=exchange.close();assert.equal(exchange.close(),close);await tick();assert.deepEqual(r.log,['reader','read','reader.cancel']);
  cancel.resolve();assert.deepEqual(await close,[]);await rejected;assert.deepEqual(r.log,['reader','read','reader.cancel','unlock']);assert.equal(getEventListeners(controller.signal,'abort').length,0);
});
test('HTTP pre-aborted operation never dispatches; completed request clears deadline timer',async t=>{
  const b=await fake(t,{limits:{http_timeout_ms:30}}),r=response();let calls=0;b.client={fetch:async()=>{calls++;return r.value;}};
  const timers=[],cleared=[],set=globalThis.setTimeout,clear=globalThis.clearTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{const id=set(fn,ms,...args);if(ms===30)timers.push(id);return id;});
  t.mock.method(globalThis,'clearTimeout',id=>{cleared.push(id);return clear(id);});
  const controller=new AbortController();controller.abort();await assert.rejects(b.fetch(url,controller.signal,false),{code:'CANCELLED'});assert.equal(calls,0);
  assert.equal((await b.fetch(url,new AbortController().signal,false)).text,'ok');await sleep(60);assert.equal(b.operations.size,0);assert.equal(calls,1);assert.equal(timers.length,2);assert.ok(timers.every(id=>cleared.includes(id)));
});
test('HTTP native slow stream respects deadline and direct close; proxy sockets are joined',async()=>{
  const sockets=new Set();let respond;const entered=()=>new Promise(resolve=>{respond=resolve;});
  const server=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/plain'});res.write('first');respond();});
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    for(const mode of ['deadline','close']){
      const b=new ImpitBackend(config({http_timeout_ms:mode==='deadline'?100:2000}));await b.start();
      const ready=entered(),pending=b.fetch(`http://127.0.0.1:${server.address().port}/`,new AbortController().signal,false),rejected=assert.rejects(pending,{code:mode==='deadline'?'TIMEOUT':'CANCELLED'});
      await ready;if(mode==='close')await b.close();await rejected;await b.close();assert.equal(b.operations.size,0);assert.equal(b.client,undefined);
    }
  }finally{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
});

test('HTTP failed proxy close still drains work and clears client; repeated close replays failure',async t=>{
  const b=await fake(t),release=deferred(),entered=deferred();
  b.proxy.close=async()=>{release.resolve();throw new Error('secret-proxy');};
  b.client={fetch:async()=>{entered.resolve();await release.promise;throw new Error('interrupted');}};
  const work=b.fetch(url,new AbortController().signal,false),rejected=assert.rejects(work,{code:'CANCELLED'});await entered.promise;
  const close=b.close();assert.equal(b.close(),close);await assert.rejects(close,{code:'INTERNAL_ERROR'});await rejected;assert.equal(b.operations.size,0);assert.equal(b.client,undefined);
  // The test owns the intentional close failure; avoid the ordinary after-hook retry.
  b.close=async()=>{};
});
test('HTTP read cancellation failure still aborts native read, joins it and releases the reader',async()=>{
  const controller=new AbortController(),exchange=new HttpExchange(controller.signal),r=response(),read=deferred(),entered=deferred();
  r.reader.read=()=>{entered.resolve();return read.promise;};
  r.reader.cancel=async()=>{r.log.push('reader.cancel');throw new Error('secret-cancel');};
  exchange.signal.addEventListener('abort',()=>read.reject(new Error('native-interrupted')),{once:true});
  await exchange.receive(async()=>r.value);const pending=exchange.read(r.value,100);const rejected=assert.rejects(pending);await entered.promise;
  const report=await exchange.close();await rejected;assert.equal(report.length,1);assert.equal(report[0].resource,'response');assert.deepEqual(r.log,['reader','reader.cancel','unlock']);
});
