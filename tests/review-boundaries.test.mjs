import {checkPlainJson} from '../dist/adapters/plain-json.js';
import {parsePlugin} from '../dist/adapters/plugin.js';
import {adapterManifest,moduleCode,pluginSource} from './plugin-fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import http from 'node:http';
import robotsParser from 'robots-parser';
import {collect,resume,readRun,validateConfig,hash,loadAdapterRegistry} from '../dist/index.js';
import {ImpitBackend} from '../dist/backends/impit.js';
import {parseResponseJson} from '../dist/adapters/response-json.js';
import {extract} from '../dist/adapters/extract.js';
import {fixture,source} from './fixture.mjs';
const explicitUndefined=()=>source({session_ref:undefined,retention:undefined,browser:{wait_selector:undefined},extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title'],id_field:undefined}});

test('optional undefined SDK fields normalize exactly like omitted JSON fields',()=>{
 const input=explicitUndefined(),normalized=validateConfig(input),fromJson=validateConfig(JSON.parse(JSON.stringify(input)));
 assert.deepEqual(validateConfig(source({extraction:{adapter:'plugin',id:'sample',version:'1',options:undefined}})).extraction.options,{});
 assert.deepEqual(normalized,fromJson);assert.equal(hash(normalized),hash(fromJson));assert.deepEqual(normalized,JSON.parse(JSON.stringify(normalized)));
});
test('SDK optional undefined fields survive durable pause and same-runtime resume',async()=>{
 const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-review-resume-')),pause=new AbortController(),events=[];
 try{
  for await(const e of collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok',site.base+'/query?id=second']},{source:explicitUndefined(),data_dir:root,pause_signal:pause.signal})){events.push(e);if(e.type==='record_committed')pause.abort();}
  assert.equal(events.at(-1).type,'run_paused');const id=events[0].run_id;
  const resumed=[];for await(const e of resume(id,{data_dir:root,source:explicitUndefined()}))resumed.push(e);
  assert.equal(resumed.at(-1).data.status,'success');assert.equal(resumed.at(-1).data.counts.records,2);assert.deepEqual(await readRun(id,{data_dir:root}),resumed.at(-1).data);
 }finally{await site.close();await rm(root,{recursive:true,force:true})}
});
test('long robots crawl delay remains cancellable without overflowing into immediate dispatch',async()=>{
 let writes=0;const backend=new ImpitBackend(validateConfig(source()),undefined,()=>{}, {get:()=>Date.now(),set:()=>{writes++}});
 const url=new URL('http://127.0.0.1/'),controller=new AbortController();
 backend.robots.set(url.origin,robotsParser(url.origin+'/robots.txt','User-agent: *\nCrawl-delay: 2147484\n'));
 const timer=setTimeout(()=>controller.abort(),80);
 try{await assert.rejects(()=>backend.pace(url,controller.signal),{code:'CANCELLED'});assert.equal(writes,0);}finally{clearTimeout(timer);await backend.close()}
});
test('CLI rejects malformed UTF-8 instead of silently replacing bytes in configuration',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collector-review-encoding-')),file=join(root,'source.json');
 try{
  const config=source({extraction:{adapter:'html',fields:{title:{selector:'encoding-marker'}},required_fields:['title']}});
  const [left,right]=JSON.stringify(config).split('encoding-marker');await writeFile(file,Buffer.concat([Buffer.from(left),Buffer.from([0xff]),Buffer.from(right)]));
  await assert.rejects(()=>promisify(execFile)(process.execPath,['dist/cli/index.js','validate','--source',file],{encoding:'utf8'}),e=>e.code===2&&JSON.parse(e.stdout).error.code==='CONFIG_INVALID');
  config.extraction.fields.title.selector='[data-name="中文"]';await writeFile(file,JSON.stringify(config));
  const valid=await promisify(execFile)(process.execPath,['dist/cli/index.js','validate','--source',file],{encoding:'utf8'});assert.equal(JSON.parse(valid.stdout).valid,true);
 }finally{await rm(root,{recursive:true,force:true})}
});
const jsonSource=()=>validateConfig(source({respect_robots_txt:false,extraction:{adapter:'json',records_path:['items'],fields:{value:['value']},required_fields:['value']}}));
const jsonPage=text=>({url:'http://127.0.0.1/data',status:200,media_type:'application/json',text,retry_after:null});
const runId='00000000-0000-4000-8000-000000000000';
test('JSON numeric overflow is a parse failure before hashing or durable writes',()=>{
 for(const value of ['1e400','-1e400','{"amount":1e400}'])assert.throws(()=>extract(jsonPage('{"items":[{"value":'+value+'}]}'),jsonSource(),runId),{code:'PARSE_ERROR'});
});
test('JSON structural limits are explicit while ordinary nested metadata stays intact',()=>{
 const deep='['.repeat(60)+'0'+']'.repeat(60);
 assert.throws(()=>extract(jsonPage('{"items":[{"value":'+deep+'}]}'),jsonSource(),runId),{code:'BUDGET_EXCEEDED'});
 const text='{"items":[{"value":{"constructor":"metadata","items":[0,false,null],"label":"中文"}}]}';
 assert.deepEqual(extract(jsonPage(text),jsonSource(),runId)[0].payload.value,JSON.parse(text).items[0].value);
});
test('invalid JSON numbers produce a failed page and allow subsequent valid pages',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collector-review-json-'));const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(req.url==='/bad'?'{"items":[{"value":1e400}]}':'{"items":[{"value":0}]}');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
 try{
  const events=[];for await(const e of collect({schema_version:'4',source_id:'fixture',seed_urls:[base+'/bad',base+'/good']},{source:jsonSource(),data_dir:root}))events.push(e);
  assert.deepEqual(events.filter(e=>e.type==='page_result').map(e=>e.data.error?.code??null),['PARSE_ERROR',null]);
  assert.equal(events.at(-1).data.status,'partial');assert.equal(events.at(-1).data.counts.records,1);assert.equal(events.find(e=>e.type==='record_committed').data.payload.value,0);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true})}
});
test('JSON depth and node ceilings accept their exact boundary',()=>{
 const nested=n=>'['.repeat(n)+'0'+']'.repeat(n);
 assert.doesNotThrow(()=>parseResponseJson(nested(48)));assert.throws(()=>parseResponseJson(nested(49)),{code:'BUDGET_EXCEEDED'});
 assert.doesNotThrow(()=>parseResponseJson(JSON.stringify(Array(199999).fill(0))));assert.throws(()=>parseResponseJson(JSON.stringify(Array(200000).fill(0))),{code:'BUDGET_EXCEEDED'});
});
test('plugin array output is accepted at its actual serialized byte limit',async()=>{
 const value={api_version:'1',validation:'valid',records:[{id:'one',payload:{title:'array',values:Array(500).fill(0)}}],links:[]};
 const bytes=Buffer.byteLength(JSON.stringify(value));assert.doesNotThrow(()=>checkPlainJson(value,bytes));
 const root=await mkdtemp(join(tmpdir(),'collector-review-array-'));
 try{
  const path=await adapterManifest(root,{code:moduleCode('return '+JSON.stringify(value))}),registry=await loadAdapterRegistry(path),entry=registry.resolve('mixed-pages','1.0.0');
  const source=limit=>validateConfig(pluginSource({limits:{max_adapter_output_bytes:limit}}));
  const signal=new AbortController().signal;
  assert.deepEqual(await parsePlugin(jsonPage('{}'),source(bytes),entry,signal),value);
  await assert.rejects(()=>parsePlugin(jsonPage('{}'),source(bytes-1),entry,signal),{code:'PARSE_ERROR'});
 }finally{await rm(root,{recursive:true,force:true})}
});
