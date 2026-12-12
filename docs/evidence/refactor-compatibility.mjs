// Test only. Run against a separately built, pinned previous checkout.
import {execFileSync} from 'node:child_process';
import {readFile,mkdtemp,cp,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const previous=process.argv[2];assert.ok(previous&&isAbsolute(previous));
const version=async root=>JSON.parse(await readFile(join(root,'package.json'),'utf8')).version.split('-').at(-1);
const prior=await version(previous),active=await version(process.cwd());
const previousCommit=execFileSync('git',['rev-parse','HEAD'],{cwd:previous,encoding:'utf8'}).trim();
assert.notEqual(prior,active);
const old=await import(pathToFileURL(join(previous,'dist/index.js'))),current=await import(pathToFileURL(join(process.cwd(),'dist/index.js')));
const {fixture,source}=await import(pathToFileURL(join(process.cwd(),'tests/fixture.mjs')));
const site=await fixture(),root=await mkdtemp(join(tmpdir(),'collector-refactor-compat-')),data=join(root,'original');
try{
 const collect=async(options={})=>{const events=[];for await(const e of old.collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok',site.base+'/query?id=second']},{data_dir:data,source:source({limits:{min_interval_ms:50}}),...options})){events.push(e);if(e.type==='record_committed')options.pause_signal?.controller?.abort()}return events;};
 const terminal=await collect(),id=terminal[0].run_id;assert.equal(terminal[0].data.adapter_version,prior);assert.equal(terminal.at(-1).data.status,'success');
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
 const sessionSource=source({session_ref:'legacy-session'}),sessionRequest=path=>({schema_version:'4',source_id:'fixture',seed_urls:[site.base+path]});
 let oldSession;for await(const e of old.collect(sessionRequest('/set-session'),{data_dir:data,source:sessionSource}))oldSession=e;
 assert.equal(oldSession.data.status,'success');
 const reused=[];for await(const e of current.collect(sessionRequest('/read-http-session'),{data_dir:data,source:sessionSource}))reused.push(e);
 assert.equal(reused[0].data.adapter_version,active);assert.equal(reused.at(-1).data.status,'success');assert.equal(reused.find(e=>e.type==='record_committed').data.payload.title,'cookie:yes');
 const sessionText=new TextDecoder('utf-8',{fatal:true}).decode(await readFile(join(data,'sessions','fixture','impit','legacy-session','state.json')));assert.equal(typeof JSON.parse(sessionText).state,'object');assert.deepEqual(await hashes(id),beforeHash);
 console.log(JSON.stringify({status:'PASS',previous_runtime:prior,current_runtime:active,previous_commit:previousCommit,journal_format:4,checks:['old-terminal-inspect','old-terminal-export-on-copy','old-terminal-cleanup-on-copy','original-state-and-content-unchanged','new-runtime-rejects-old-paused-binding','rejected-resume-preserves-old-state-and-content','old-runtime-can-still-resume','old-runtime-session-committed','current-runtime-reuses-old-cookie-session','session-remains-readable-utf8-object'],terminal_content_sha256:beforeHash,paused_content_sha256:pausedHashes},null,2));
}finally{await site.close();await rm(root,{recursive:true,force:true})}
