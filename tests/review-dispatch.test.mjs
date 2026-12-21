import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, collectMany, readRun, resume, validateConfig, validateRequest } from '../dist/index.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { RunStore } from '../dist/storage/run-store.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { source } from './fixture.mjs';

async function directory(t) {
  const data = await mkdtemp(join(tmpdir(),'collector-dispatch-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  return data;
}
const request = (source_id,url) => ({schema_version:'4',source_id,seed_urls:[url]});

test('validate the stored URL length as well as the original input length', () => {
  const config = validateConfig(source());
  const base = 'http://127.0.0.1/';
  const exact = base + 'a'.repeat(8192-base.length-9) + '中';
  assert.equal(new URL(exact).href.length,8192);
  validateRequest(request('fixture',exact),config);
  assert.throws(()=>validateRequest(request('fixture',exact+'a'),config),{code:'CONFIG_INVALID'});
});

test('a paused run must never be created with a seed its own resume rejects',async t=>{
  const data_dir=await directory(t);
  const url='http://127.0.0.1/'+'界'.repeat(1000);
  await assert.rejects(Array.fromAsync(collect(request('fixture',url),{
    data_dir,source:source(),pause_signal:AbortSignal.abort()
  })),{code:'CONFIG_INVALID'});
  assert.deepEqual(await readdir(data_dir),[]);
});

test('empty URL fragments cannot duplicate the same HTTP request under a different key',()=>{
  const config=validateConfig(source()),url='http://127.0.0.1/page';
  validateRequest(request('fixture',url+'%23'),config);
  assert.throws(()=>validateRequest(request('fixture',url+'#'),config),{code:'POLICY_DENIED'});
});

test('batch does not silently ignore budgets at the wrong SDK level',async t=>{
  const data_dir=await directory(t);
  const job={source:source(),request:request('fixture','http://127.0.0.1/')};
  await assert.rejects(Array.fromAsync(collectMany([job],{
    data_dir,max_total_attempts:0,pause_signal:AbortSignal.abort()
  })),{code:'CONFIG_INVALID'});
  assert.deepEqual(await readdir(data_dir),[]);
});

// Both attempts have permits. The second has not dispatched a request yet.
// Hold the first response until its peer reaches pacing so startup order cannot affect this test.
for(const stage of ['session-save','attempt-commit']) test('a same-host permit must observe a 429 before sending during '+stage,
  {timeout:15000},async t=>{
  const data_dir=await directory(t);
  const waiting=Promise.withResolvers(), release=Promise.withResolvers(), peerResult=Promise.withResolvers();
  const hits=[];
  const server=createServer(async (req,res)=>{
    hits.push(req.url);
    if(req.url==='/limit'){
      await waiting.promise;
      res.writeHead(429,{'retry-after':'120'}).end();
    } else res.writeHead(200,{'content-type':'text/html'}).end('<h1>unexpected</h1>');
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));});
  const base='http://127.0.0.1:'+server.address().port;
  const ids=new Map();
  const pace=ImpitBackend.prototype.pace;
  t.mock.method(ImpitBackend.prototype,'pace',async function(url,...rest){
    if(url.pathname==='/peer'){waiting.resolve();await release.promise;}
    return pace.call(this,url,...rest);
  });
  const append=RunStore.prototype.appendEvent;
  t.mock.method(RunStore.prototype,'appendEvent',async function(event,...rest){
    if(event.type==='run_started')ids.set(event.run_id,event.data.source_id);
    const out=await append.call(this,event,...rest);
    if(event.type==='attempt_result'){
      if(ids.get(event.run_id)==='peer')peerResult.resolve();
      else if(stage==='attempt-commit')release.resolve();
    }
    return out;
  });
  if(stage==='session-save'){
    const save=SessionStore.prototype.save;
    let held=false;
    t.mock.method(SessionStore.prototype,'save',async function(){
      if(!held){
        held=true;
        release.resolve();
        await peerResult.promise;
      }
      return save.call(this);
    });
  }
  const jobs=['limit','peer'].map(source_id=>({
    source:source({source_id,respect_robots_txt:false,limits:{min_interval_ms:0,http_timeout_ms:7000,run_timeout_ms:12000}}),
    request:request(source_id,base+'/'+source_id)
  }));
  const events=await Array.fromAsync(collectMany(jobs,{data_dir,signal:t.signal,
    limits:{concurrency:2,per_origin_concurrency:2,max_total_attempts:2}}));
  assert.deepEqual(hits,['/limit']);
  const attempts=events.filter(x=>x.event.type==='attempt_result');
  assert.equal(attempts.length,2);
  const deadline=attempts[0].event.data.not_before;
  assert.ok(Date.parse(deadline)>Date.now());
  for(const {event,source_id} of attempts){
    assert.equal(event.data.error.code,'RATE_LIMITED');
    assert.equal(event.data.not_before,deadline);
    const state=await readRun(event.run_id,{data_dir});
    assert.equal(state.lifecycle_state,'paused');
    assert.equal(state.not_before,deadline);
    assert.equal(state.counts.network_requests,source_id==='peer'?0:1);
    const again=await Array.fromAsync(resume(event.run_id,{data_dir}));
    assert.equal(again.at(-1).data.not_before,deadline);
  }
  assert.deepEqual(hits,['/limit']);
});

async function fakePage(t,status,stage) {
  const url='http://127.0.0.1/page';
  const config=validateConfig(source({mode:'browser',session_ref:'test',session_clear_on_auth_failure:true,respect_robots_txt:false}));
  const backend=new BrowserBackend(config,{backend:'chromium',version:'fixture'},{ensureRobots:async()=>{}},await directory(t));
  t.after(()=>backend.close());
  const generation=backend.generation;
  const page=new EventEmitter();
  const response=()=>page.emit('response',{
    request:()=>({isNavigationRequest:()=>false}), status:()=>status, headers:()=>({'retry-after':'23'})
  });
  const calls={invalidations:0,closes:0};
  Object.assign(page,{
    goto:async()=>{
      if(stage==='navigation'){response();throw new Error('interrupted navigation');}
      if(stage==='timeout-close')throw new Error('navigation timeout');
    },
    url:()=>url,content:async()=>'<h1>ok</h1>',frames:()=>[],
    close:async()=>{calls.closes++;if(stage==='close'||stage==='timeout-close')response();}
  });
  Object.assign(generation.gate,{bind:async()=>{},unbind:async()=>{},idle:async()=>{}});
  Object.assign(generation.session,{
    save:async()=>{if(stage==='save')response();},
    invalidate:async()=>{calls.invalidations++;}
  });
  Object.assign(generation,{start:async()=>{},context:{newPage:async()=>page,cookies:async()=>[],unrouteAll:async()=>{}}});
  return {backend,page,calls,fetch:()=>backend.fetch(url,new AbortController().signal)};
}

for(const status of [401,429]) for(const stage of ['navigation','save','close','timeout-close']){
  test('browser handles '+status+' during '+stage+' and detaches its page listeners',async t=>{
    const {page,calls,fetch}=await fakePage(t,status,stage);
    await assert.rejects(fetch(),status===401?{code:'AUTH_REQUIRED'}:{code:'RATE_LIMITED',retry_after_ms:23000});
    assert.equal(calls.invalidations,status===401?1:0);
    assert.equal(calls.closes,1);
    assert.equal(page.listenerCount('response'),0);
    assert.equal(page.listenerCount('crash'),0);
  });
}
