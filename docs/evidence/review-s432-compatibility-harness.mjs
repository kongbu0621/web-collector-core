// Test-only compatibility check. Run from the S4.3.2 repository with the absolute
// path to a separately compiled S4.3.1 checkout as the first argument.
import {readFile,mkdtemp,cp,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import http from 'node:http';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const previous=process.argv[2];assert.ok(previous&&isAbsolute(previous));
const old=await import(pathToFileURL(join(previous,'dist/index.js'))),current=await import(pathToFileURL(join(process.cwd(),'dist/index.js')));
const {fixture,source}=await import(pathToFileURL(join(process.cwd(),'tests/fixture.mjs')));
const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-s432-compat-')),data=join(root,'original');
try{
 const collect=async(options={})=>{const events=[];for await(const e of old.collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok',site.base+'/query?id=second']},{data_dir:data,source:source({limits:{min_interval_ms:50}}),...options})){events.push(e);if(e.type==='record_committed')options.pause_signal?.controller?.abort()}return events;};
 const terminal=await collect(),id=terminal[0].run_id;assert.equal(terminal[0].data.adapter_version,'s4.3.1');assert.equal(terminal.at(-1).data.status,'success');
 const hashes=async id=>Object.fromEntries(await Promise.all(['events.jsonl','records.jsonl','run.sqlite'].map(async name=>[name,createHash('sha256').update(await readFile(join(data,'runs',id,name))).digest('hex')])));
 const before=await current.readRun(id,{data_dir:data}),beforeHash=await hashes(id),copy=join(root,'copy');await cp(data,copy,{recursive:true});
 const exported=await current.exportRun(id,{data_dir:copy,format:'json'});assert.equal(exported.records,2);
 assert.equal((await current.planCleanup({data_dir:copy,retain_days:0,run_ids:[id]})).totals.candidates,1);
 assert.equal((await current.executeCleanup({data_dir:copy,retain_days:0,run_ids:[id]})).totals.deleted_runs,1);
 assert.equal(JSON.parse(await readFile(join(copy,'cleanup',id,'receipt.json'))).state,'completed');assert.deepEqual(await current.readRun(id,{data_dir:data}),before);assert.deepEqual(await hashes(id),beforeHash);
 const pause=new AbortController();pause.signal.controller=pause;const events=await collect({pause_signal:pause.signal}),pausedId=events[0].run_id;assert.equal(events.at(-1).type,'run_paused');
 const pausedBefore=await current.readRun(pausedId,{data_dir:data}),pausedHashes=await hashes(pausedId);
 await assert.rejects(async()=>{for await(const _ of current.resume(pausedId,{data_dir:data})){}},{code:'RESUME_INCOMPATIBLE'});
 assert.deepEqual(await current.readRun(pausedId,{data_dir:data}),pausedBefore);assert.deepEqual(await hashes(pausedId),pausedHashes);
 let resumed;for await(const e of old.resume(pausedId,{data_dir:data}))resumed=e;assert.equal(resumed.type,'run_finished');assert.equal(resumed.data.status,'success');assert.equal(resumed.data.counts.records,2);
 const badServer=http.createServer((_req,res)=>{res.setHeader('content-type','application/json');res.end('{"items":[{"value":{"__proto__":"metadata","x":1}}]}');});
 await new Promise(resolve=>badServer.listen(0,'127.0.0.1',resolve));
 try{
  const broken=[];for await(const e of old.collect({schema_version:'4',source_id:'fixture',seed_urls:['http://127.0.0.1:'+badServer.address().port+'/data']},{data_dir:data,source:source({respect_robots_txt:false,extraction:{adapter:'json',records_path:['items'],fields:{value:['value']},required_fields:['value']}})}))broken.push(e);
  const brokenId=broken[0].run_id;assert.equal(broken.at(-1).data.status,'success');
  const brokenBefore=await current.readRun(brokenId,{data_dir:data}),brokenHash=await hashes(brokenId);assert.equal(brokenBefore.counts.records,1);
  const brokenCopy=join(root,'legacy-json-copy');await cp(data,brokenCopy,{recursive:true});
  for(const runtime of [old,current])await assert.rejects(()=>runtime.exportRun(brokenId,{data_dir:brokenCopy,format:'json'}),{code:'STORAGE_ERROR'});
  assert.deepEqual(await current.readRun(brokenId,{data_dir:data}),brokenBefore);assert.deepEqual(await hashes(brokenId),brokenHash);
 }finally{badServer.closeAllConnections();await new Promise(resolve=>badServer.close(resolve));}
 console.log(JSON.stringify({status:'PASS',previous_runtime:'s4.3.1',current_runtime:'s4.3.2',previous_commit:'f713f9d6f95cbaf50e6c8bcc7614a9afca20876d',journal_format:4,checks:['old-terminal-inspect','old-terminal-export-on-copy','old-terminal-cleanup-on-copy','original-state-and-content-unchanged','new-runtime-rejects-old-paused-binding','rejected-resume-preserves-old-state-and-content','old-runtime-can-still-resume','legacy-json-run-summary-readable','legacy-json-integrity-failure-not-silently-exported','legacy-json-original-journal-unchanged'],terminal_content_sha256:beforeHash,paused_content_sha256:pausedHashes},null,2));
}finally{await site.close();await rm(root,{recursive:true,force:true})}
