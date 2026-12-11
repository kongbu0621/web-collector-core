import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import http from 'node:http';
import {collect,resume,readRun,exportRun,validateConfig,hash} from '../dist/index.js';
import {extract} from '../dist/adapters/extract.js';
import {discover} from '../dist/adapters/discover.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {source} from './fixture.mjs';
const runId='00000000-0000-4000-8000-000000000000';
const config=extra=>validateConfig(source({respect_robots_txt:false,...extra}));
const jsonConfig=()=>config({extraction:{adapter:'json',records_path:['items'],fields:{value:['value']},required_fields:['value']}});
const page=(text,media_type='application/json')=>({url:'http://127.0.0.1/data',status:200,media_type,text,retry_after:null});
const jsonBody=key=>' {"items":[{"value":{"'+key+'":"metadata","x":1}}]}';
async function setup(t,handler){
 const root=await mkdtemp(join(tmpdir(),'collector-consistency-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const hits=[],server=http.createServer((req,res)=>{hits.push(req.url);handler(req,res)});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 return {root,hits,base:'http://127.0.0.1:'+server.address().port};
}
const request=urls=>({schema_version:'4',source_id:'fixture',seed_urls:urls});
async function drain(iterator){const events=[];for await(const e of iterator)events.push(e);return events;}

test('JSON members that cannot survive record validation fail before commitment',()=>{
 assert.throws(()=>extract(page(jsonBody('__proto__')),jsonConfig(),runId),{code:'PARSE_ERROR'});
 for(const key of ['constructor','prototype']){
  const record=extract(page(jsonBody(key)),jsonConfig(),runId)[0];
  assert.equal(record.payload.value[key],'metadata');assert.equal(record.content_hash,hash(record.payload));
 }
});
test('a rejected JSON page never poisons committed data across pause, resume and export',async t=>{
 const site=await setup(t,(req,res)=>{res.setHeader('content-type','application/json');res.end(req.url==='/bad'?jsonBody('__proto__'):JSON.stringify({items:[{value:req.url}]}));});
 const pause=new AbortController(),events=[];
 for await(const e of collect(request([site.base+'/bad',site.base+'/one',site.base+'/two']),{source:jsonConfig(),data_dir:site.root,pause_signal:pause.signal})){events.push(e);if(e.type==='record_committed')pause.abort();}
 assert.equal(events.at(-1).type,'run_paused');
 assert.deepEqual(events.filter(e=>e.type==='page_result').map(e=>e.data.error?.code??null),['PARSE_ERROR',null]);
 const id=events[0].run_id,after=await drain(resume(id,{data_dir:site.root})),summary=after.at(-1).data;
 assert.equal(summary.status,'partial');assert.equal(summary.counts.records,2);assert.equal(summary.counts.failed_pages,1);
 assert.deepEqual(await readRun(id,{data_dir:site.root}),summary);
 const exported=await exportRun(id,{data_dir:site.root,format:'json'}),records=JSON.parse(await readFile(join(site.root,exported.path),'utf8'));
 assert.deepEqual(records.map(r=>r.payload.value),['/one','/two']);assert.ok(records.every(r=>r.content_hash===hash(r.payload)));
 assert.deepEqual(site.hits,['/bad','/one','/two']);
});
test('a matched next-page element with a missing or empty href is not an exhausted listing',()=>{
 const source=config({discovery:{next_selector:'.next'}});
 for(const text of ['<a class="next">More</a>','<a class="next" href="">More</a>']){
  const result=discover(page(text,'text/html'),source);assert.equal(result.stats.pagination_rejected,1);assert.equal(result.stats.invalid_urls,1);assert.equal(result.urls.length,0);
 }
 assert.equal(discover(page('<p>Last page</p>','text/html'),source).stats.pagination_rejected,0);
 assert.equal(discover(page('<a class="next" href="/next">More</a>','text/html'),source).urls[0].url,'http://127.0.0.1/next');
});
test('missing next-page targets retain records but report capped coverage and a partial result',async t=>{
 const site=await setup(t,(_req,res)=>{res.setHeader('content-type','text/html');res.end('<h1>Item</h1><a class="next">More</a>');});
 const events=await drain(collect(request([site.base+'/listing']),{source:config({discovery:{next_selector:'.next'}}),data_dir:site.root}));
 const summary=events.at(-1).data;assert.equal(summary.status,'partial');assert.equal(summary.coverage,'capped');assert.equal(summary.stop_reason,'pagination_target_rejected');assert.equal(summary.counts.records,1);assert.equal(summary.discovery.pagination_rejected,1);
 assert.deepEqual(await readRun(events[0].run_id,{data_dir:site.root}),summary);assert.equal(site.hits.length,1);
});
test('exhausting the total attempt budget on a failed page reports the pending coverage cap',async t=>{
 const site=await setup(t,(_req,res)=>{res.statusCode=404;res.setHeader('content-type','text/html');res.end('<h1>Missing</h1>');});
 const events=await drain(collect(request([site.base+'/missing',site.base+'/pending']),{source:config({limits:{min_interval_ms:0,max_total_attempts:1}}),data_dir:site.root}));
 const summary=events.at(-1).data;assert.equal(summary.coverage,'capped');assert.equal(summary.stop_reason,'max_total_attempts');assert.equal(summary.counts.attempts,1);assert.equal(summary.counts.pending_pages,1);assert.equal(summary.errors.HTTP_ERROR,1);assert.equal(summary.resumable,false);
 assert.deepEqual(await readRun(events[0].run_id,{data_dir:site.root}),summary);assert.deepEqual(site.hits,['/missing']);
});
test('session byte limit includes its newline and a rejected save preserves the last readable state',async t=>{
 const root=await mkdtemp(join(tmpdir(),'collector-session-limit-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=config({session_ref:'exact-boundary'}),store=new SessionStore(),maxBytes=8*1024*1024;
 const path=join(root,'sessions',source.source_id,'impit',source.session_ref,'state.json');
 await store.open(root,source,'impit','fixture');
 try{
  store.state={blob:''};await store.save();const overhead=(await readFile(path)).length;
  store.state.blob='x'.repeat(maxBytes-overhead);await store.save();const before=await readFile(path);assert.equal(before.length,maxBytes);
  store.state.blob+='x';await assert.rejects(()=>store.save(),{code:'STORAGE_ERROR'});assert.deepEqual(await readFile(path),before);
 }finally{await store.close();}
 const reopened=new SessionStore();try{await reopened.open(root,source,'impit','fixture');assert.ok(reopened.state.blob.length>0);}finally{await reopened.close();}
});

test('attempt-cap reporting preserves complete, partial, paused and cancelled outcomes',async t=>{
 const site=await setup(t,(req,res)=>{res.statusCode=req.url==='/missing'?404:200;res.setHeader('content-type','text/html');res.end('<h1>Item</h1>');});
 const cases=[
  {paths:['/one'],limit:1,status:'success',coverage:'complete',reason:'queue_exhausted'},
  {paths:['/missing'],limit:1,status:'failed',coverage:'unknown',reason:'page_failures'},
  {paths:['/one','/missing','/pending'],limit:2,status:'partial',coverage:'capped',reason:'max_total_attempts'},
  {paths:['/one','/pending'],limit:1,action:'pause',status:null,coverage:'unknown',reason:'caller_paused'},
  {paths:['/one','/pending'],limit:1,action:'cancel',status:'cancelled',coverage:'unknown',reason:'caller_cancelled'},
 ];
 for(const item of cases){
  const control=new AbortController(),events=[];
  for await(const e of collect(request(item.paths.map(p=>site.base+p)),{source:config({limits:{min_interval_ms:0,max_total_attempts:item.limit}}),data_dir:site.root,...(item.action==='pause'?{pause_signal:control.signal}:item.action==='cancel'?{signal:control.signal}:{})})){events.push(e);if(item.action&&e.type==='record_committed')control.abort();}
  const summary=events.at(-1).data;assert.equal(summary.status,item.status);assert.equal(summary.coverage,item.coverage);assert.equal(summary.stop_reason,item.reason);assert.equal(summary.resumable,item.action==='pause');assert.deepEqual(await readRun(summary.run_id,{data_dir:site.root}),summary);
 }
});
