// Use the same assertions against the frozen RF0 checkout for differential
// verification. Without this optional variable the normal suite tests RF1.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fixture,source} from './fixture.mjs';
const runtime=process.env.COLLECTOR_RF1_COMPARE_ROOT ?? fileURLToPath(new URL('..',import.meta.url));
const load=path=>import(pathToFileURL(join(runtime,'dist',path)).href);
const {collect,resume,readRun,exportRun}=await load('index.js');
const {RunStore}=await load('storage/run-store.js');
const {ImpitBackend}=await load('backends/impit.js');
const {Channel}=await load('core/channel.js');
const {CollectorError}=await load('contracts/errors.js');
const drain=async stream=>{const out=[];for await(const event of stream)out.push(event);return out;};
async function setup(t,path='/ok',limit=10000){
 const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-rf1-'));
 t.after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
 return {site,root,config:source({respect_robots_txt:false,limits:{min_interval_ms:0,run_timeout_ms:limit}}),request:{schema_version:'4',source_id:'fixture',seed_urls:[site.base+path]}};
}
async function entry(kind,env){
 if(kind==='collect')return options=>collect(env.request,{source:env.config,data_dir:env.root,...options});
 const pause=new AbortController();pause.abort();
 const first=await drain(collect(env.request,{source:env.config,data_dir:env.root,pause_signal:pause.signal}));
 assert.equal(first.at(-1).type,'run_paused');assert.equal(first.at(-1).data.counts.attempts,0);
 return options=>resume(first[0].run_id,{data_dir:env.root,...options});
}
for(const kind of ['collect','resume'])for(const order of ['pause-cancel','cancel-pause'])test('RF1 '+kind+' pre-aborted dual signals '+order,async t=>{
 const env=await setup(t),invoke=await entry(kind,env),pause=new AbortController(),cancel=new AbortController();
 for(const action of order.split('-'))(action==='pause'?pause:cancel).abort();
 const end=(await drain(invoke({pause_signal:pause.signal,signal:cancel.signal}))).at(-1);
 assert.equal(end.data.status,'cancelled');assert.equal(end.data.stop_reason,'caller_cancelled');assert.equal(end.data.counts.attempts,0);
 assert.equal(env.site.hits.length,0);assert.deepEqual(await readRun(end.run_id,{data_dir:env.root}),end.data);
});
for(const kind of ['collect','resume'])for(const order of ['cancel-pause','pause-budget-cancel','cooldown-pause-budget'])test('RF1 '+kind+' closing order '+order,async t=>{
 const timed=order.includes('budget'),env=await setup(t,order.startsWith('cooldown')?'/status/429':'/ok',timed?1200:10000),invoke=await entry(kind,env);
 const pause=new AbortController(),cancel=new AbortController(),close=ImpitBackend.prototype.close;let injected=false,events;
 ImpitBackend.prototype.close=async function(){
  await close.call(this);if(injected)return;injected=true;
  if(order==='cancel-pause'){cancel.abort();pause.abort();}
  else {pause.abort();await delay(1300);if(order==='pause-budget-cancel')cancel.abort();}
 };
 try{events=await drain(invoke({pause_signal:pause.signal,signal:cancel.signal}));}finally{ImpitBackend.prototype.close=close;}
 assert.equal(injected,true);const s=events.at(-1).data;
 assert.equal(s.status,order.startsWith('cooldown')?null:'cancelled');assert.equal(s.stop_reason,order.startsWith('cooldown')?'caller_paused':'caller_cancelled');
 assert.equal(s.coverage,'unknown');assert.equal(s.counts.records,order.startsWith('cooldown')?0:1);assert.equal(s.counts.attempts,1);
 if(timed)assert.equal(s.elapsed_ms,1200);
 if(order.startsWith('cooldown'))assert.ok(s.not_before);
 assert.deepEqual(await readRun(s.run_id,{data_dir:env.root}),s);
});
test('RF1 repeated early resume retains cooldown, attempts and elapsed budget',async t=>{
 const env=await setup(t,'/status/429');let previous=(await drain(collect(env.request,{source:env.config,data_dir:env.root}))).at(-1).data;
 const hits=env.site.hits.length;
 for(let i=0;i<3;i++){
  const events=await drain(resume(previous.run_id,{data_dir:env.root})),next=events.at(-1).data;
  assert.equal(events.length,1);assert.equal(events[0].type,'run_paused');assert.equal(next.stop_reason,'rate_limited');
  assert.equal(next.seq,previous.seq+1);assert.equal(next.not_before,previous.not_before);assert.equal(next.elapsed_ms,previous.elapsed_ms);assert.deepEqual(next.counts,previous.counts);
  previous=next;
 }
 assert.equal(env.site.hits.length,hits);
});
for(const eventType of ['run_resumed','record_committed'])test('RF1 resume '+eventType+' delivery precedes the new budget interval',async t=>{
 const env=await setup(t,'/ok',1200);env.request.seed_urls.push(env.site.base+'/query?id=second');
 const append=RunStore.prototype.appendEvent;let injected=false,id;
 RunStore.prototype.appendEvent=async function(event){if(event.type==='record_committed'&&!injected){injected=true;throw new CollectorError('STORAGE_ERROR','fixture','Before record event.');}return append.call(this,event);};
 try{await assert.rejects(async()=>{for await(const e of collect(env.request,{source:env.config,data_dir:env.root}))id??=e.run_id;},{code:'STORAGE_ERROR'});}
 finally{RunStore.prototype.appendEvent=append;}
 assert.equal(injected,true);const before=await readRun(id,{data_dir:env.root});assert.equal(before.counts.pending_pages,1);assert.equal(before.counts.records,1);
 const put=Channel.prototype.put;let delayed=false,events;const started=performance.now();
 Channel.prototype.put=async function(event){if(event.type===eventType&&!delayed){delayed=true;await delay(1300);}return put.call(this,event);};
 try{events=await drain(resume(id,{data_dir:env.root}));}finally{Channel.prototype.put=put;}
 const end=events.at(-1).data;assert.equal(delayed,true);assert.ok(performance.now()-started>=1300);assert.equal(end.status,'success');
 assert.ok(end.elapsed_ms<1200);assert.ok(end.elapsed_ms>=before.elapsed_ms);assert.equal(end.counts.records,2);assert.equal(end.counts.attempts,2);
 assert.equal(env.site.hits.filter(h=>h.url==='/ok').length,1);
});
for(const finalState of ['success','paused'])test('RF1 '+finalState+' ending commit survives output failure and late cancellation',async t=>{
 const env=await setup(t),pause=new AbortController(),cancel=new AbortController(),append=RunStore.prototype.appendEvent,events=[];let committed;
 RunStore.prototype.appendEvent=async function(e){await append.call(this,e);if(e.type==='run_finished'||e.type==='run_paused'){committed=e;cancel.abort();throw new CollectorError('STORAGE_ERROR','fixture','After ending commit.');}};
 try{await assert.rejects(async()=>{for await(const e of collect(env.request,{source:env.config,data_dir:env.root,pause_signal:pause.signal,signal:cancel.signal})){events.push(e);if(finalState==='paused'&&e.type==='record_committed')pause.abort();}},{code:'STORAGE_ERROR'});}
 finally{RunStore.prototype.appendEvent=append;}
 assert.ok(committed);assert.equal(events.some(e=>e.type==='run_finished'||e.type==='run_paused'),false);
 const state=await readRun(committed.run_id,{data_dir:env.root});assert.deepEqual(state,committed.data);assert.equal(state.status,finalState==='success'?'success':null);
 assert.equal((await exportRun(state.run_id,{data_dir:env.root,format:'json'})).records,1);
 if(finalState==='success')await assert.rejects(()=>drain(resume(state.run_id,{data_dir:env.root})),{code:'RESUME_INCOMPATIBLE'});
 else {const hits=env.site.hits.length;assert.equal((await drain(resume(state.run_id,{data_dir:env.root}))).at(-1).data.status,'success');assert.equal(env.site.hits.length,hits);}
});
for(const signal of ['SIGINT','SIGTERM'])test('RF1 CLI '+signal+' after terminal commit plus output failure keeps durable success',async t=>{
 const env=await setup(t);const script=`
import {writeFile} from 'node:fs/promises';
import {RunStore} from './dist/storage/run-store.js';
import {CollectorError} from './dist/contracts/errors.js';
import {setTimeout as delay} from 'node:timers/promises';
await writeFile(${JSON.stringify(join(env.root,'source.json'))},${JSON.stringify(JSON.stringify(env.config))});
await writeFile(${JSON.stringify(join(env.root,'request.json'))},${JSON.stringify(JSON.stringify(env.request))});
const append=RunStore.prototype.appendEvent;
RunStore.prototype.appendEvent=async function(e){await append.call(this,e);if(e.type==='run_finished'){process.kill(process.pid,${JSON.stringify(signal)});await delay(25);throw new CollectorError('STORAGE_ERROR','fixture','After terminal commit.');}};
await import('./dist/cli/index.js');`;
 let result;try{await promisify(execFile)(process.execPath,['--input-type=module','-e',script,'--','collect','--source',join(env.root,'source.json'),'--request',join(env.root,'request.json'),'--data-dir',env.root],{cwd:runtime,encoding:'utf8',timeout:15000});assert.fail('Expected CLI error');}catch(e){result=e;}
 assert.equal(result.code,4,result.stderr);const events=result.stdout.trim().split('\n').map(JSON.parse),id=events.find(e=>e.type==='run_started').run_id;
 assert.equal(events.at(-1).error.code,'STORAGE_ERROR');assert.equal(events.some(e=>e.type==='run_finished'),false);
 const state=await readRun(id,{data_dir:env.root});assert.equal(state.status,'success');assert.equal((await exportRun(id,{data_dir:env.root,format:'json'})).records,1);
});
