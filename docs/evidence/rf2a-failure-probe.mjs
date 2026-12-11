// Run from built RF2a. Argument: immutable, separately built RF1 checkout.
import {mkdtemp,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const baseline=process.argv[2];assert.ok(baseline&&isAbsolute(baseline));
const {fixture,source}=await import(pathToFileURL(join(process.cwd(),'tests/fixture.mjs')));
const site=await fixture(),observations=[];
try{
 for(const [runtime,path] of [['rf1',baseline],['rf2a',process.cwd()]])for(const scenario of ['D01','startup-storage-cancel']){
  const load=file=>import(pathToFileURL(join(path,'dist',file)));
  const {collect,readRun,resume}=await load('index.js'),{RunStore}=await load('storage/run-store.js');
  const {ImpitBackend}=await load('backends/impit.js'),{CollectorError}=await load('contracts/errors.js');
  const root=await mkdtemp(join(tmpdir(),'collector-rf2-probe-')),control=new AbortController(),events=[];
  const commit=RunStore.prototype.commitPage,close=ImpitBackend.prototype.close,start=ImpitBackend.prototype.start;
  let code,injected=false;
  try{
   if(scenario==='D01'){
    RunStore.prototype.commitPage=async function(){throw new CollectorError('STORAGE_ERROR','fixture','Primary storage failure.');};
    ImpitBackend.prototype.close=async function(){await close.call(this);if(!injected){injected=true;throw new Error('Secondary cleanup failure');}};
   }else ImpitBackend.prototype.start=async function(){await start.call(this);if(!injected){injected=true;control.abort();throw new CollectorError('STORAGE_ERROR','fixture','Startup storage failure.');}};
   try{for await(const event of collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']},{source:source({respect_robots_txt:false,limits:{min_interval_ms:0}}),data_dir:root,signal:control.signal}))events.push(event);}
   catch(error){code=error.code;}
  }finally{RunStore.prototype.commitPage=commit;ImpitBackend.prototype.close=close;ImpitBackend.prototype.start=start;}
  try{
   const state=await readRun(events[0].run_id,{data_dir:root});
   const result={runtime,scenario,injected,error:code??null,lifecycle:state.lifecycle_state,resumable:state.resumable,terminal_emitted:events.some(e=>['run_finished','run_paused'].includes(e.type))};
   if(runtime==='rf2a'){
    assert.equal(code,'STORAGE_ERROR');assert.equal(result.terminal_emitted,false);assert.equal(state.resumable,true);
    let end;for await(const event of resume(events[0].run_id,{data_dir:root}))end=event;
    assert.equal(end.data.status,'success');result.resume_status=end.data.status;
   }else if(scenario==='D01')assert.equal(code,'INTERNAL_ERROR');
   else{assert.equal(code,undefined);assert.equal(state.lifecycle_state,'cancelled');assert.equal(state.resumable,false);}
   observations.push(result);
  }finally{await rm(root,{recursive:true,force:true});}
 }
 console.log(JSON.stringify({status:'PASS',previous_commit:'8618b63675ad41b64fd2eb95f64ce6421e9716a4',observations},null,2));
}finally{await site.close();}
