import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BasicCrawler} from '@crawlee/basic';
import {FileSystemStorageBackend} from '@crawlee/fs-storage';
import {collect,resume,readRun} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {ImpitBackend} from '../dist/backends/impit.js';
import {TimeBudget} from '../dist/core/time-budget.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {fixture,source} from './fixture.mjs';
async function setup(t){
 const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-rf2-'));
 t.after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
 return {root,config:source({respect_robots_txt:false,limits:{min_interval_ms:0}}),request:{schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']}};
}
const drain=async iterator=>{const events=[];for await(const event of iterator)events.push(event);return events;};
for(const stop of ['none','pause','cancel'])for(const cleanup of ['throw','reject'])test('D01 all owners release once: '+stop+' / '+cleanup,async t=>{
 const {root,config,request}=await setup(t),pause=new AbortController(),cancel=new AbortController(),events=[],counts=new Map();
 const originals=[];const instrument=(prototype,name,wrapper)=>{const original=prototype[name];originals.push(()=>{prototype[name]=original;});prototype[name]=wrapper(original);};
 const count=object=>counts.set(object,(counts.get(object)??0)+1);
 let primary=false,secondary=false;
 instrument(RunStore.prototype,'commitPage',()=>async function(){primary=true;if(stop==='pause')pause.abort();if(stop==='cancel')cancel.abort();throw new CollectorError('STORAGE_ERROR','fixture','Primary storage failure.');});
 instrument(ImpitBackend.prototype,'close',original=>async function(){
  count(this);await original.call(this);
  if(cleanup==='reject'&&!secondary){secondary=true;throw new Error('Secondary close failure');}
 });
 for(const [prototype,method] of [[BasicCrawler.prototype,'destroy'],[FileSystemStorageBackend.prototype,'teardown'],[SessionStore.prototype,'close'],[RunStore.prototype,'close']])
  instrument(prototype,method,original=>function(...args){count(this);return original.apply(this,args);});
 instrument(TimeBudget.prototype,'finish',original=>function(){
  count(this);original.call(this);
  if(cleanup==='throw'&&!secondary){secondary=true;throw new Error('Synchronous budget cleanup failure');}
 });
 try{await assert.rejects(async()=>{for await(const event of collect(request,{source:config,data_dir:root,pause_signal:pause.signal,signal:cancel.signal}))events.push(event);},{code:'STORAGE_ERROR'});}
 finally{for(const restore of originals.reverse())restore();}
 assert.equal(primary,true);assert.equal(secondary,true);
 // Crawlee can invoke its own storage teardown; that borrowed operation is not
 // an extra collector-owned release. All other direct owners release once.
 for(const [object,count] of counts)if(!(object instanceof FileSystemStorageBackend))assert.equal(count,1,object.constructor.name);
 assert.equal([...counts.keys()].some(object=>object instanceof TimeBudget),true);
 assert.equal(events.some(event=>event.type==='run_finished'||event.type==='run_paused'),false);
 const id=events[0].run_id,state=await readRun(id,{data_dir:root});assert.equal(state.resumable,true);
 const end=(await drain(resume(id,{data_dir:root}))).at(-1);assert.equal(end.data.status,'success');assert.equal(end.data.counts.records,1);
});
test('a later storage cleanup failure dominates an earlier ordinary backend cleanup failure',async t=>{
 const {root,config,request}=await setup(t),close=ImpitBackend.prototype.close,session=SessionStore.prototype.close;const events=[];let sessionClosed=false;
 ImpitBackend.prototype.close=async function(){await close.call(this);throw new Error('First backend cleanup failure');};
 SessionStore.prototype.close=async function(){await session.call(this);sessionClosed=true;throw new CollectorError('STORAGE_ERROR','fixture','Later session cleanup failure.');};
 try{await assert.rejects(async()=>{for await(const event of collect(request,{source:config,data_dir:root}))events.push(event);},{code:'STORAGE_ERROR'});}
 finally{ImpitBackend.prototype.close=close;SessionStore.prototype.close=session;}
 assert.equal(sessionClosed,true);assert.equal(events.some(event=>event.type==='run_finished'),false);
 assert.equal((await drain(resume(events[0].run_id,{data_dir:root}))).at(-1).data.status,'success');
});
test('store release failure after the ending commit never rewrites the durable ending',async t=>{
 const {root,config,request}=await setup(t),close=RunStore.prototype.close,events=[];let closes=0;
 RunStore.prototype.close=async function(){closes++;await close.call(this);throw new CollectorError('STORAGE_ERROR','fixture','Final release failure.');};
 try{await assert.rejects(async()=>{for await(const event of collect(request,{source:config,data_dir:root}))events.push(event);},{code:'STORAGE_ERROR'});}
 finally{RunStore.prototype.close=close;}
 assert.equal(closes,1);const end=events.at(-1);assert.equal(end.type,'run_finished');
 assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});
test('early consumer return joins the producer before releasing the store once',async t=>{
 const {root,config,request}=await setup(t),close=RunStore.prototype.close;let closes=0,id;
 RunStore.prototype.close=async function(){closes++;await close.call(this);};
 try{for await(const event of collect(request,{source:config,data_dir:root})){id=event.run_id;break;}}
 finally{RunStore.prototype.close=close;}
 assert.equal(closes,1);const state=await readRun(id,{data_dir:root});
 assert.equal(state.lifecycle_state,'cancelled');assert.equal(state.resumable,false);
});
test('resume validation failure releases the reopened store once and permits a matching resume',async t=>{
 const {root,config,request}=await setup(t),pause=new AbortController();pause.abort();
 const events=await drain(collect(request,{source:config,data_dir:root,pause_signal:pause.signal})),id=events[0].run_id;
 const close=RunStore.prototype.close;let closes=0;
 RunStore.prototype.close=async function(){closes++;await close.call(this);};
 try{await assert.rejects(()=>drain(resume(id,{data_dir:root,source:{...config,source_version:'changed'}})),{code:'RESUME_INCOMPATIBLE'});}
 finally{RunStore.prototype.close=close;}
 assert.equal(closes,1);assert.equal((await drain(resume(id,{data_dir:root}))).at(-1).data.status,'success');
});
for(const stop of ['pause','cancel'])for(const stage of ['session','backend'])test('startup storage failure outranks concurrent '+stop+' at '+stage,async t=>{
 const {root,config,request}=await setup(t),control=new AbortController(),events=[];
 const prototype=stage==='session'?SessionStore.prototype:ImpitBackend.prototype,method=stage==='session'?'open':'start',original=prototype[method];let injected=false;
 prototype[method]=async function(...args){await original.apply(this,args);if(!injected){injected=true;control.abort();throw new CollectorError('STORAGE_ERROR','fixture','Startup storage failure.');}};
 try{await assert.rejects(async()=>{for await(const event of collect(request,{source:config,data_dir:root,[stop==='pause'?'pause_signal':'signal']:control.signal}))events.push(event);},{code:'STORAGE_ERROR'});}
 finally{prototype[method]=original;}
 assert.equal(injected,true);assert.equal(events.some(event=>event.type==='run_finished'||event.type==='run_paused'),false);
 const id=events[0].run_id;assert.equal((await readRun(id,{data_dir:root})).resumable,true);
 assert.equal((await drain(resume(id,{data_dir:root}))).at(-1).data.status,'success');
});
