import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {collect,resume,readRun,exportRun} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {ImpitBackend} from '../dist/backends/impit.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {fixture,source} from './fixture.mjs';

async function setup(t,limits={}){
 const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-lifecycle-'));
 t.after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
 return {site,root,config:source({respect_robots_txt:false,limits:{min_interval_ms:0,...limits}}),request:{schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']}};
}
const drain=async stream=>{const events=[];for await(const event of stream)events.push(event);return events;};

for(const stage of ['backend-close','terminal-snapshot'])for(const action of ['pause','cancel'])test(action+' during '+stage+' is reflected in the durable final event',async t=>{
 const {root,site,config,request}=await setup(t),control=new AbortController();
 const close=ImpitBackend.prototype.close,snapshot=RunStore.prototype.snapshot;
 let injected=false,events;
 const stop=()=>{if(!injected){injected=true;control.abort();}};
 if(stage==='backend-close')ImpitBackend.prototype.close=async function(){await close.call(this);stop();};
 else RunStore.prototype.snapshot=async function(name,value){await snapshot.call(this,name,value);if(name==='state.json'&&value.lifecycle_state!=='running')stop();};
 try{events=await drain(collect(request,{source:config,data_dir:root,...(action==='pause'?{pause_signal:control.signal}:{signal:control.signal})}));}
 finally{ImpitBackend.prototype.close=close;RunStore.prototype.snapshot=snapshot;}
 assert.equal(injected,true);
 const end=events.at(-1),id=end.run_id;
 assert.equal(end.type,action==='pause'?'run_paused':'run_finished');
 assert.equal(end.data.status,action==='pause'?null:'cancelled');
 assert.equal(end.data.stop_reason,action==='pause'?'caller_paused':'caller_cancelled');
 assert.equal(end.data.counts.records,1);assert.deepEqual(await readRun(id,{data_dir:root}),end.data);
 assert.deepEqual(JSON.parse(await readFile(join(root,'runs',id,'state.json'),'utf8')),end.data);
 assert.deepEqual(JSON.parse((await readFile(join(root,'runs',id,'events.jsonl'),'utf8')).trim().split('\n').at(-1)),end);
 assert.equal((await exportRun(id,{data_dir:root,format:'json'})).records,1);
 if(action==='pause'){
  const hits=site.hits.length,resumed=await drain(resume(id,{data_dir:root}));assert.equal(resumed.at(-1).data.status,'success');
  assert.equal(resumed.at(-1).data.counts.attempts,1);assert.equal(site.hits.length,hits);
 }else await assert.rejects(()=>drain(resume(id,{data_dir:root})),{code:'RESUME_INCOMPATIBLE'});
});

for(const action of ['pause','cancel'])test(action+' while a resumed run closes preserves its prior records and attempt budget',async t=>{
 const {root,site,config,request}=await setup(t),firstPause=new AbortController();request.seed_urls.push(site.base+'/query?id=second');
 const first=[];for await(const e of collect(request,{source:config,data_dir:root,pause_signal:firstPause.signal})){
  first.push(e);if(e.type==='record_committed')firstPause.abort();
 }
 assert.equal(first.at(-1).type,'run_paused');const id=first[0].run_id,control=new AbortController(),close=ImpitBackend.prototype.close;
 ImpitBackend.prototype.close=async function(){await close.call(this);control.abort();};
 let resumed;try{resumed=await drain(resume(id,{data_dir:root,...(action==='pause'?{pause_signal:control.signal}:{signal:control.signal})}));}
 finally{ImpitBackend.prototype.close=close;}
 const end=resumed.at(-1);assert.equal(end.type,action==='pause'?'run_paused':'run_finished');assert.equal(end.data.status,action==='pause'?null:'cancelled');
 assert.equal(end.data.counts.records,2);assert.equal(end.data.counts.attempts,2);assert.ok(resumed[0].seq>first.at(-1).seq);
 assert.deepEqual(await readRun(id,{data_dir:root}),end.data);
 assert.equal((await exportRun(id,{data_dir:root,format:'json'})).records,2);
 if(action==='pause'){const hits=site.hits.length;assert.equal((await drain(resume(id,{data_dir:root}))).at(-1).data.status,'success');assert.equal(site.hits.length,hits);}
});

for(const signal of ['SIGINT','SIGTERM'])test('CLI '+signal+' during backend close reports the matching exit code and durable status',async t=>{
 const {root,config,request}=await setup(t),configPath=join(root,'source.json'),requestPath=join(root,'request.json');
 await writeFile(configPath,JSON.stringify(config));await writeFile(requestPath,JSON.stringify(request));
 const script=`import {ImpitBackend} from './dist/backends/impit.js';
import {setTimeout as delay} from 'node:timers/promises';
const close=ImpitBackend.prototype.close;let stopped=false;
ImpitBackend.prototype.close=async function(){await close.call(this);if(!stopped){stopped=true;process.kill(process.pid,${JSON.stringify(signal)});await delay(40);}};
await import('./dist/cli/index.js');`;
 let result,code=0;
 try{result=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,'--','collect','--source',configPath,'--request',requestPath,'--data-dir',root],{encoding:'utf8',timeout:12000});}
 catch(error){result=error;code=error.code;}
 assert.equal(code,signal==='SIGINT'?5:130,result.stderr);
 const events=result.stdout.trim().split('\n').map(line=>JSON.parse(line)),end=events.at(-1);
 assert.equal(end.type,signal==='SIGINT'?'run_paused':'run_finished');assert.equal(end.data.status,signal==='SIGINT'?null:'cancelled');
 assert.equal(end.data.counts.records,1);assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});

for(const stage of ['record','terminal-snapshot','successive-snapshots'])test('cancellation supersedes an earlier pause before final publication at '+stage,async t=>{
 const {root,config,request}=await setup(t),pause=new AbortController(),cancel=new AbortController(),snapshot=RunStore.prototype.snapshot;
 let injected=false;const events=[];
 if(stage!=='record')RunStore.prototype.snapshot=async function(name,value){
  await snapshot.call(this,name,value);
  if(name==='state.json'&&value.lifecycle_state!=='running'){
   if(!injected){injected=true;pause.abort();if(stage==='terminal-snapshot')cancel.abort();}
   else if(stage==='successive-snapshots')cancel.abort();
  }
 };
 try{for await(const e of collect(request,{source:config,data_dir:root,pause_signal:pause.signal,signal:cancel.signal})){
  events.push(e);if(stage==='record'&&e.type==='record_committed'){injected=true;pause.abort();cancel.abort();}
 }}finally{RunStore.prototype.snapshot=snapshot;}
 assert.equal(injected,true);const end=events.at(-1);
 assert.equal(end.type,'run_finished');assert.equal(end.data.status,'cancelled');assert.equal(end.data.resumable,false);
 assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});

for(const wait of ['asynchronous','synchronous'])test('a cumulative deadline reached during '+wait+' backend close cannot become success',async t=>{
 const {root,config,request}=await setup(t,{run_timeout_ms:1200}),close=ImpitBackend.prototype.close;let delayed=false;
 ImpitBackend.prototype.close=async function(){await close.call(this);if(!delayed){delayed=true;if(wait==='asynchronous')await delay(1300);else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1300);}};
 let events;try{events=await drain(collect(request,{source:config,data_dir:root}));}finally{ImpitBackend.prototype.close=close;}
 assert.equal(delayed,true);const end=events.at(-1);
 assert.equal(end.data.status,'partial');assert.equal(end.data.stop_reason,'run_timeout');assert.equal(end.data.coverage,'capped');
 assert.equal(end.data.counts.records,1);assert.equal(end.data.errors.BUDGET_EXCEEDED,1);
 assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});

for(const action of ['none','pause','cancel'])test('a budget journal failure during backend close stays an error after '+action,async t=>{
 const {root,site,config,request}=await setup(t),close=ImpitBackend.prototype.close,setElapsed=RunStore.prototype.setElapsed;
 let closing=false,injected=false;const events=[],control=new AbortController();
 ImpitBackend.prototype.close=async function(){await close.call(this);if(!closing){closing=true;if(action!=='none')control.abort();await delay(450);}};
 RunStore.prototype.setElapsed=function(value){
  if(closing&&!injected){injected=true;throw new CollectorError('STORAGE_ERROR','storage','Fixture journal write failed.');}
  return setElapsed.call(this,value);
 };
 try{await assert.rejects(async()=>{for await(const e of collect(request,{source:config,data_dir:root,...(action==='pause'?{pause_signal:control.signal}:action==='cancel'?{signal:control.signal}:{})}))events.push(e);},{code:'STORAGE_ERROR'});}
 finally{ImpitBackend.prototype.close=close;RunStore.prototype.setElapsed=setElapsed;}
 assert.equal(injected,true);assert.ok(!events.some(e=>e.type==='run_finished'||e.type==='run_paused'));
 const id=events[0].run_id,hits=site.hits.length,state=await readRun(id,{data_dir:root});assert.equal(state.resumable,true);assert.equal(state.counts.records,1);
 const resumed=await drain(resume(id,{data_dir:root}));assert.equal(resumed.at(-1).data.status,'success');assert.equal(site.hits.length,hits);
});

for(const state of ['success','paused'])test('cancellation after the '+state+' event is published does not rewrite its journal',async t=>{
 const {root,config,request}=await setup(t),pause=new AbortController(),cancel=new AbortController();let end;
 for await(const event of collect(request,{source:config,data_dir:root,pause_signal:pause.signal,signal:cancel.signal})){
  if(state==='paused'&&event.type==='record_committed')pause.abort();
  if(event.type==='run_finished'||event.type==='run_paused'){end=event;cancel.abort();}
 }
 assert.equal(end.data.status,state==='success'?'success':null);assert.equal(end.type,state==='success'?'run_finished':'run_paused');
 assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});

for(const state of ['success','paused'])test('cancellation after '+state+' journal commit but before event delivery cannot revise that commit',async t=>{
 const {root,config,request}=await setup(t),pause=new AbortController(),cancel=new AbortController(),appendEvent=RunStore.prototype.appendEvent;
 let injected=false,end;
 RunStore.prototype.appendEvent=async function(event){
  await appendEvent.call(this,event);
  if(event.type==='run_finished'||event.type==='run_paused'){injected=true;cancel.abort();}
 };
 try{for await(const event of collect(request,{source:config,data_dir:root,pause_signal:pause.signal,signal:cancel.signal})){
  if(state==='paused'&&event.type==='record_committed')pause.abort();
  if(event.type==='run_finished'||event.type==='run_paused')end=event;
 }}finally{RunStore.prototype.appendEvent=appendEvent;}
 assert.equal(injected,true);assert.equal(end.data.status,state==='success'?'success':null);
 assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});
