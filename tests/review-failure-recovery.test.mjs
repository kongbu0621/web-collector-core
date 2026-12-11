import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {collect,resume,readRun,exportRun} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {fixture,source} from './fixture.mjs';

async function setup(t){
 const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-failed-page-'));
 t.after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
 return {site,root,config:source({respect_robots_txt:false,limits:{min_interval_ms:0}}),request:{schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok',site.base+'/status/404']}};
}
const drain=async stream=>{const events=[];for await(const event of stream)events.push(event);return events;};

for(const stage of ['page-commit','page-event-before','page-event-after'])for(const action of ['none','pause','cancel'])test('failed-page '+stage+' storage fault stays recoverable with '+action,async t=>{
 const {root,site,config,request}=await setup(t),commitPage=RunStore.prototype.commitPage,appendEvent=RunStore.prototype.appendEvent;
 const control=new AbortController(),events=[];let injected=false,failure;
 const fail=()=>{injected=true;if(action!=='none')control.abort();throw new CollectorError('STORAGE_ERROR','storage','Fixture failed-page persistence error.');};
 if(stage==='page-commit')RunStore.prototype.commitPage=async function(result,...args){if(result.page_status==='failed'&&!injected)fail();return commitPage.call(this,result,...args);};
 else RunStore.prototype.appendEvent=async function(event){
  if(event.type==='page_result'&&event.data.page_status==='failed'&&!injected){if(stage==='page-event-after')await appendEvent.call(this,event);fail();}
  return appendEvent.call(this,event);
 };
 try{for await(const event of collect(request,{source:config,data_dir:root,...(action==='pause'?{pause_signal:control.signal}:action==='cancel'?{signal:control.signal}:{})}))events.push(event);}
 catch(error){failure=error;}
 finally{RunStore.prototype.commitPage=commitPage;RunStore.prototype.appendEvent=appendEvent;}
 assert.equal(injected,true);assert.equal(failure?.code,'STORAGE_ERROR','A journal failure must escape the scheduler as STORAGE_ERROR');
 assert.ok(!events.some(e=>e.type==='run_finished'||e.type==='run_paused'),'Storage failure must not publish a terminal or paused outcome');
 const id=events[0].run_id,before=await readRun(id,{data_dir:root}),hits=site.hits.length;
 assert.equal(before.resumable,true);assert.equal(before.counts.records,1);assert.equal(before.counts.attempts,2);
 assert.equal((await exportRun(id,{data_dir:root,format:'json'})).records,1);
 const recovered=await drain(resume(id,{data_dir:root})),end=recovered.at(-1);
 assert.equal(end.data.status,'partial');assert.equal(end.data.counts.records,1);assert.equal(end.data.counts.attempts,2);
 assert.equal(end.data.counts.failed_pages,1);assert.equal(site.hits.length,hits,'Recovery must reuse the durable HTTP failure and not repeat either request');
 assert.deepEqual(await readRun(id,{data_dir:root}),end.data);
 const journal=(await readFile(join(root,'runs',id,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(journal.filter(e=>e.type==='page_result'&&e.data.page_status==='failed').length,1);
 assert.equal(journal.filter(e=>e.type==='run_finished').length,1);
 assert.deepEqual(journal.map(e=>e.seq),Array.from({length:journal.length},(_,i)=>i+1));
});

test('an ordinary HTTP page failure remains a terminal partial result',async t=>{
 const {root,config,request}=await setup(t),events=await drain(collect(request,{source:config,data_dir:root})),end=events.at(-1);
 assert.equal(end.type,'run_finished');assert.equal(end.data.status,'partial');assert.equal(end.data.counts.records,1);
 assert.equal(end.data.errors.HTTP_ERROR,1);assert.equal(end.data.resumable,false);
 assert.deepEqual(await readRun(end.run_id,{data_dir:root}),end.data);
});

test('a real failed-page JSONL append fault preserves the authoritative event for recovery',async t=>{
 const {root,site,config,request}=await setup(t),open=fs.promises.open,events=[];let injected=false,failure;
 fs.promises.open=async(...args)=>{
  const file=await open(...args);
  if(String(args[0]).startsWith(root+'/')&&String(args[0]).endsWith('/events.jsonl')){
   const write=file.writeFile.bind(file);
   file.writeFile=async(value,...rest)=>{
    const event=JSON.parse(String(value));
    if(!injected&&event.type==='page_result'&&event.data.page_status==='failed'){
     injected=true;throw Object.assign(new Error('Private fixture append failure'),{code:'EIO'});
    }
    return write(value,...rest);
   };
  }
  return file;
 };syncBuiltinESMExports();
 try{for await(const event of collect(request,{source:config,data_dir:root}))events.push(event);}
 catch(error){failure=error;}
 finally{fs.promises.open=open;syncBuiltinESMExports();}
 assert.equal(injected,true);assert.equal(failure?.code,'STORAGE_ERROR');assert.ok(!failure.message.includes('Private fixture'));
 const id=events[0].run_id,before=await readRun(id,{data_dir:root}),hits=site.hits.length;
 assert.equal(before.resumable,true);assert.equal(before.counts.failed_pages,1);assert.equal(before.counts.records,1);
 const path=join(root,'runs',id,'events.jsonl');
 assert.ok(!(await readFile(path,'utf8')).includes('"page_status":"failed"'),'Derived output was not appended');
 const end=(await drain(resume(id,{data_dir:root}))).at(-1);
 assert.equal(end.data.status,'partial');assert.equal(end.data.counts.attempts,2);assert.equal(site.hits.length,hits);
 const journal=(await readFile(path,'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(journal.filter(e=>e.type==='page_result'&&e.data.page_status==='failed').length,1);
 assert.deepEqual(await readRun(id,{data_dir:root}),end.data);
});
