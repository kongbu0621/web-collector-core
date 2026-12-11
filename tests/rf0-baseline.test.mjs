// RF0 characterizes the merged S4.3.6 runtime. D01 is a known defect, not a
// desired contract: replace its observation with the corrected assertion in RF2.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {collect,resume,readRun,exportRun} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {ImpitBackend} from '../dist/backends/impit.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {finalize} from '../dist/core/finalize.js';
import {fixture,source} from './fixture.mjs';

async function setup(t,path='/ok',limit=10000){
  const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-rf0-'));
  t.after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
  return {site,root,config:source({respect_robots_txt:false,limits:{min_interval_ms:0,run_timeout_ms:limit}}),
    request:{schema_version:'4',source_id:'fixture',seed_urls:[site.base+path]}};
}
const drain=async stream=>{const events=[];for await(const e of stream)events.push(e);return events;};
const terminal=e=>e.type==='run_finished'||e.type==='run_paused';

for(const order of ['pause-first','budget-first'])test('RF0 order-sensitive pause and deadline: '+order,async t=>{
  const {root,config,request}=await setup(t,'/ok',1200),pause=new AbortController(),close=ImpitBackend.prototype.close;
  let injected=false,events;
  ImpitBackend.prototype.close=async function(){
    await close.call(this);if(injected)return;injected=true;
    if(order==='pause-first')pause.abort();
    await delay(1300);
    if(order==='budget-first')pause.abort();
  };
  try{events=await drain(collect(request,{source:config,data_dir:root,pause_signal:pause.signal}));}
  finally{ImpitBackend.prototype.close=close;}
  assert.equal(injected,true);const end=events.at(-1),state=end.data;
  assert.equal(state.elapsed_ms,1200);assert.equal(state.counts.records,1);
  assert.equal(end.type,order==='pause-first'?'run_paused':'run_finished');
  assert.equal(state.status,order==='pause-first'?null:'partial');
  assert.equal(state.stop_reason,order==='pause-first'?'caller_paused':'run_timeout');
  assert.equal(state.coverage,order==='pause-first'?'unknown':'capped');
  assert.deepEqual(await readRun(end.run_id,{data_dir:root}),state);
});

for(const action of ['none','pause','cancel'])test('RF0 cooldown plus deadline and '+action,async t=>{
  const {root,config,request}=await setup(t,'/status/429',1200),control=new AbortController(),close=ImpitBackend.prototype.close;
  let injected=false,events;
  ImpitBackend.prototype.close=async function(){
    await close.call(this);if(injected)return;injected=true;
    await delay(1300);if(action!=='none')control.abort();
  };
  try{events=await drain(collect(request,{source:config,data_dir:root,
    ...(action==='pause'?{pause_signal:control.signal}:action==='cancel'?{signal:control.signal}:{})}));}
  finally{ImpitBackend.prototype.close=close;}
  assert.equal(injected,true);const end=events.at(-1),state=end.data;
  assert.equal(state.elapsed_ms,1200);assert.equal(state.counts.pending_pages,1);assert.equal(state.counts.records,0);
  assert.equal(end.type,action==='cancel'?'run_finished':'run_paused');
  assert.equal(state.status,action==='cancel'?'cancelled':null);
  assert.equal(state.stop_reason,action==='cancel'?'caller_cancelled':'rate_limited');
  assert.equal(state.coverage,action==='cancel'?'unknown':'capped');
  assert.deepEqual(await readRun(end.run_id,{data_dir:root}),state);
});

for(const action of ['none','pause','cancel'])test('RF0 page INTERNAL_ERROR followed by '+action,async t=>{
  const {root,config,request}=await setup(t),control=new AbortController(),fetch=ImpitBackend.prototype.fetch;
  let injected=false,events;
  ImpitBackend.prototype.fetch=async function(){injected=true;if(action!=='none')control.abort();throw new CollectorError('INTERNAL_ERROR','fixture','Fixture page failure.');};
  try{events=await drain(collect(request,{source:config,data_dir:root,
    ...(action==='pause'?{pause_signal:control.signal}:action==='cancel'?{signal:control.signal}:{})}));}
  finally{ImpitBackend.prototype.fetch=fetch;}
  assert.equal(injected,true);const end=events.at(-1),state=end.data;
  assert.equal(state.status,action==='none'?'failed':action==='pause'?null:'cancelled');
  assert.equal(state.stop_reason,action==='none'?'INTERNAL_ERROR':action==='pause'?'caller_paused':'caller_cancelled');
  assert.equal(state.counts.pending_pages,1);assert.equal(state.counts.records,0);
  assert.equal(state.errors.INTERNAL_ERROR,action==='none'?1:undefined);
  assert.deepEqual(await readRun(end.run_id,{data_dir:root}),state);
});

test('RF0 D01 observed defect: cleanup failure masks the primary storage error',async t=>{
  const {root,config,request}=await setup(t),commit=RunStore.prototype.commitPage,close=ImpitBackend.prototype.close;
  const events=[];let primary=false,cleanup=false;
  RunStore.prototype.commitPage=async function(){primary=true;throw new CollectorError('STORAGE_ERROR','fixture','Fixture primary storage failure.');};
  ImpitBackend.prototype.close=async function(){await close.call(this);if(!cleanup){cleanup=true;throw new Error('Fixture cleanup failure.');}};
  try{await assert.rejects(async()=>{for await(const e of collect(request,{source:config,data_dir:root}))events.push(e);},{code:'INTERNAL_ERROR'});}
  finally{RunStore.prototype.commitPage=commit;ImpitBackend.prototype.close=close;}
  assert.equal(primary,true);assert.equal(cleanup,true);assert.equal(events.some(terminal),false);
  const id=events[0].run_id,before=await readRun(id,{data_dir:root});
  assert.equal(before.lifecycle_state,'running');assert.equal(before.resumable,true);assert.equal(before.counts.records,0);
  const recovered=(await drain(resume(id,{data_dir:root}))).at(-1);
  assert.equal(recovered.data.status,'success');assert.equal(recovered.data.counts.records,1);
});

test('RF0 multiple cleanup failures attempt every release but report only the first',async()=>{
  const calls=[],first=new Error('first'),second=new CollectorError('STORAGE_ERROR','fixture','second');
  await assert.rejects(()=>finalize([
    ()=>{calls.push('sync');throw first;},
    async()=>{calls.push('async');throw second;},
    ()=>{calls.push('last');},
  ]),error=>error===first);
  assert.deepEqual(calls,['sync','async','last']);
});

test('RF0 multi-record event commit is not historical event replay on resume',async t=>{
  const {site,root,config,request}=await setup(t,'/items');
  config.extraction={...config.extraction,item_selector:'article'};
  const append=RunStore.prototype.appendEvent,events=[];let injected=false,committed;
  RunStore.prototype.appendEvent=async function(event){
    await append.call(this,event);
    if(event.type==='record_committed'&&!injected){injected=true;committed=event;throw new CollectorError('STORAGE_ERROR','fixture','Fixture derived event failure.');}
  };
  try{await assert.rejects(async()=>{for await(const e of collect(request,{source:config,data_dir:root}))events.push(e);},{code:'STORAGE_ERROR'});}
  finally{RunStore.prototype.appendEvent=append;}
  assert.equal(injected,true);assert.equal(events.filter(e=>e.type==='record_committed').length,0);
  const id=events[0].run_id,hits=site.hits.length,before=await readRun(id,{data_dir:root});
  assert.equal(before.counts.records,2);assert.equal(before.seq,committed.seq);
  const resumed=await drain(resume(id,{data_dir:root})),records=resumed.filter(e=>e.type==='record_committed');
  assert.equal(records.length,1);assert.notEqual(records[0].data.record_key,committed.data.record_key);
  assert.equal(site.hits.length,hits);assert.equal(resumed.at(-1).data.counts.attempts,1);
  const output=await exportRun(id,{data_dir:root,format:'json'});
  assert.equal(JSON.parse(await readFile(join(root,output.path),'utf8')).length,2);
  const journal=(await readFile(join(root,'runs',id,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(journal.filter(e=>e.type==='record_committed').length,2);
  assert.deepEqual(journal.map(e=>e.seq),journal.map((_,i)=>i+1));
});
