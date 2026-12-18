import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir,lstat,utimes,symlink,link,unlink} from 'node:fs/promises';
import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {spawn,execFile} from 'node:child_process';import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';import {createHash,randomUUID} from 'node:crypto';
import {collect,executeCleanup,planCleanup,cleanupResultSchema,readRun,resume,exportRun,validateConfig} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';import {maintenanceLock} from '../dist/storage/maintenance.js';
import {fixture,source} from './fixture.mjs';
let site;before(async()=>{site=await fixture()});after(async()=>site.close());
async function setup(t){const root=await mkdtemp(join(tmpdir(),'collector-cleanup-execute-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
async function run(root,extra={},options={}){const events=[];for await(const event of collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok',site.base+'/query?id=second']},{data_dir:root,source:source(extra),...options}))events.push(event);return {id:events[0].run_id,events};}
async function touch(path,date){const s=await lstat(path);if(s.isDirectory())for(const name of await readdir(path))await touch(join(path,name),date);await utimes(path,date,date);}
async function age(root,id,days=20){const date=new Date(Date.now()-days*86400000),db=new DatabaseSync(join(root,'runs',id,'run.sqlite'));
 const life=JSON.parse(db.prepare("SELECT value FROM meta WHERE key='lifecycle'").get().value);life.finished_at=date.toISOString();db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(life));
 // Both copies of the terminal summary are committed in the same transaction.
 db.prepare("UPDATE events SET json=json_set(json,'$.data.finished_at',?) WHERE seq=(SELECT MAX(seq) FROM events)").run(date.toISOString());
 const first=JSON.parse(db.prepare('SELECT json FROM events WHERE seq=1').get().json);first.timestamp=date.toISOString();db.prepare('UPDATE events SET json=? WHERE seq=1').run(JSON.stringify(first));db.close();
 await touch(join(root,'runs',id),date);try{await touch(join(root,'exports',id),date)}catch(e){if(e.code!=='ENOENT')throw e;}}
async function snapshot(root){const result={};async function walk(path,rel){const s=await lstat(path);result[rel]={mtime:s.mtimeMs,size:s.size,mode:s.mode};if(s.isFile())result[rel].hash=createHash('sha256').update(await readFile(path)).digest('hex');if(s.isDirectory())for(const name of await readdir(path))await walk(join(path,name),rel+'/'+name);}await walk(root,'');return result;}
const candidate=(p,id)=>p.entries.find(e=>e.run_id===id&&e.paths[0]?.startsWith('runs/'));
const outcome=(p,id)=>p.entries.find(e=>e.run_id===id&&['deleted','pending','failed'].includes(e.outcome));
async function missing(path){await assert.rejects(()=>lstat(path),{code:'ENOENT'})}

test('apply removes an expired terminal run and all its exports; receipt is durable and repeated apply is idempotent',async t=>{
 const root=await setup(t),{id}=await run(root);await exportRun(id,{data_dir:root,format:'json'});await exportRun(id,{data_dir:root,format:'csv'});await age(root,id);
 const plan=await planCleanup({data_dir:root}),expected=candidate(plan,id);assert.equal(expected.decision,'candidate');assert.equal(plan.execution_supported,true);
 const result=await executeCleanup({data_dir:root});cleanupResultSchema.parse(result);assert.equal(result.status,'completed',JSON.stringify(result));assert.equal(result.totals.deleted_runs,1);assert.equal(result.totals.deleted_bytes,expected.bytes);
 await missing(join(root,'runs',id));await missing(join(root,'exports',id));const receipt=JSON.parse(await readFile(join(root,outcome(result,id).receipt_path),'utf8'));
 assert.equal(receipt.state,'completed');assert.equal(receipt.items.length,0);assert.ok(!JSON.stringify(receipt).includes(site.base));
 const before=await snapshot(join(root,'cleanup'));assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,0);assert.deepEqual(await snapshot(join(root,'cleanup')),before);
 await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json'}),{code:'RESUME_INCOMPATIBLE'});
});
test('per-source retention uses the configured duration and an explicit command override',async t=>{
 const root=await setup(t),{id}=await run(root,{retention:{retain_days:30}});await age(root,id,10);
 assert.equal(candidate(await planCleanup({data_dir:root}),id).reason,'not_expired');assert.equal(candidate(await planCleanup({data_dir:root,retain_days:5}),id).decision,'candidate');
 assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,0);assert.equal((await executeCleanup({data_dir:root,retain_days:5})).totals.deleted_runs,1);
 for(const retention of [{retain_days:-1},{source_max_days:Infinity},{retain_days:36501},{unexpected:true}])assert.throws(()=>validateConfig(source({retention})),{code:'CONFIG_INVALID'});
});
test('source maximum is anchored to run start and cannot be extended by a fresh export or longer local override',async t=>{
 const root=await setup(t),{id}=await run(root,{retention:{retain_days:30,source_max_days:3}});await age(root,id,10);await exportRun(id,{data_dir:root,format:'json'});
 const entry=candidate(await planCleanup({data_dir:root,retain_days:100}),id);assert.equal(entry.source_max_days,3);assert.equal(entry.local_retain_days,100);assert.equal(entry.reason,'expired');
 assert.equal((await executeCleanup({data_dir:root,retain_days:100})).totals.deleted_runs,1);
});
test('fresh exports still extend local retention when no source maximum applies',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);await exportRun(id,{data_dir:root,format:'json'});
 assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,0);assert.equal((await readRun(id,{data_dir:root})).counts.records,2);
});
test('paused and active runs stay intact even with source_max_days zero; later resume works',async t=>{
 const root=await setup(t),pause=new AbortController();let id;
 for await(const event of collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok',site.base+'/query?id=next']},{data_dir:root,source:source({retention:{retain_days:0,source_max_days:0}}),pause_signal:pause.signal})){
  id??=event.run_id;if(event.type==='record_committed'){const live=await executeCleanup({data_dir:root,retain_days:0});assert.equal(live.totals.deleted_runs,0);assert.ok(live.entries.some(e=>e.run_id===id&&e.reason==='busy'));pause.abort();}}
 const before=await readRun(id,{data_dir:root});const kept=await executeCleanup({data_dir:root,retain_days:0});assert.ok(kept.entries.some(e=>e.reason==='active_or_resumable'));assert.deepEqual(await readRun(id,{data_dir:root}),before);
 let last;for await(const e of resume(id,{data_dir:root}))last=e;assert.equal(last.data.status,'success');assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,1);
});
test('a live export writer is protected and the global admission lock blocks a concurrent cleanup/export',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);const store=new RunStore(id);await store.openForExport(root);
 try{assert.ok((await executeCleanup({data_dir:root})).entries.some(e=>e.run_id===id&&e.reason==='busy'));}finally{await store.close()}
 const guard=await maintenanceLock(root);try{await assert.rejects(()=>executeCleanup({data_dir:root}),{code:'RESUME_INCOMPATIBLE'});await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json'}),{code:'RESUME_INCOMPATIBLE'});}finally{guard.close()}
 assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,1);
});
test('run selection cannot delete other expired runs, sessions, user notes or orphan exports',async t=>{
 const root=await setup(t),a=await run(root),b=await run(root);await age(root,a.id);await age(root,b.id);await mkdir(join(root,'sessions'));await writeFile(join(root,'sessions','keep'),'session-fixture');await writeFile(join(root,'notes.txt'),'user-file');const orphan=randomUUID();await mkdir(join(root,'exports',orphan),{recursive:true});await writeFile(join(root,'exports',orphan,'keep'),'orphan');
 const result=await executeCleanup({data_dir:root,run_ids:[a.id]});assert.equal(result.totals.deleted_runs,1);assert.equal((await readRun(b.id,{data_dir:root})).counts.records,2);assert.equal(await readFile(join(root,'sessions','keep'),'utf8'),'session-fixture');assert.equal(await readFile(join(root,'notes.txt'),'utf8'),'user-file');assert.equal(await readFile(join(root,'exports',orphan,'keep'),'utf8'),'orphan');
});
test('incomplete scans and pre-cancellation delete nothing; invalid selectors fail before mutation',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);const before=await snapshot(join(root,'runs'));
 const result=await executeCleanup({data_dir:root,max_entries:1});assert.equal(result.status,'partial');assert.equal(result.totals.deleted_runs,0);assert.deepEqual(await snapshot(join(root,'runs')),before);
 const cancel=new AbortController();cancel.abort();await assert.rejects(()=>executeCleanup({data_dir:root,signal:cancel.signal}),{code:'CANCELLED'});
 for(const run_ids of [[],['../outside'],['not-a-run']])await assert.rejects(()=>executeCleanup({data_dir:root,run_ids}),{code:'CONFIG_INVALID'});
 await missing(join(root,'cleanup'));
});
test('unknown files, symlinks and hardlinks protect an entire candidate without touching their targets',async t=>{
 const root=await setup(t),outside=await setup(t);await writeFile(join(outside,'keep'),'outside');
 for(const kind of ['unknown','symlink','hardlink']){
  const {id}=await run(root);await age(root,id);const path=join(root,'runs',id,kind==='unknown'?'notes.txt':'records.jsonl');
  if(kind==='unknown')await writeFile(path,'keep');else{await unlink(path);if(kind==='symlink')await symlink(join(outside,'keep'),path);else await link(join(outside,'keep'),path);}
  const result=await executeCleanup({data_dir:root,retain_days:0,run_ids:[id]});assert.equal(result.totals.deleted_runs,0);assert.ok(result.entries.some(e=>e.run_id===id&&['unsafe_entry','unknown_entry'].includes(e.reason)));assert.equal(await readFile(join(outside,'keep'),'utf8'),'outside');
 }
});
test('cancellation after the first unlink leaves a pending receipt and subsequent apply completes the same operation',async t=>{
 const root=await setup(t),{id}=await run(root);await exportRun(id,{data_dir:root,format:'json'});await age(root,id);const cancel=new AbortController(),original=fs.promises.unlink;let hit=false;
 fs.promises.unlink=async path=>{const result=await original(path);if(!hit&&String(path).includes('/cleanup/'+id+'/run/')){hit=true;cancel.abort();}return result;};syncBuiltinESMExports();
 let first;try{first=await executeCleanup({data_dir:root,signal:cancel.signal})}finally{fs.promises.unlink=original;syncBuiltinESMExports()}
 assert.equal(hit,true);assert.equal(first.status,'cancelled');assert.equal(first.totals.pending,1);await missing(join(root,'runs',id));const record=JSON.parse(await readFile(join(root,'cleanup',id,'receipt.json'),'utf8'));assert.equal(record.state,'deleting');
 await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json'}),{code:'RESUME_INCOMPATIBLE'});
 const done=await executeCleanup({data_dir:root});assert.equal(done.status,'completed',JSON.stringify(done));assert.equal(done.totals.deleted_runs,1);const after=JSON.parse(await readFile(join(root,'cleanup',id,'receipt.json'),'utf8'));assert.equal(after.operation_id,record.operation_id);assert.equal(after.state,'completed');
});
test('unlink failure reports pending rather than success and can be retried without losing unrelated data',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);await writeFile(join(root,'keep'),'outside-scope');const original=fs.promises.unlink;
 fs.promises.unlink=async path=>{if(String(path).includes('/cleanup/'+id+'/run/'))throw Object.assign(new Error('fixture-private-path'),{code:'EIO'});return original(path)};syncBuiltinESMExports();
 let first;try{first=await executeCleanup({data_dir:root})}finally{fs.promises.unlink=original;syncBuiltinESMExports()}
 assert.equal(first.status,'partial');assert.equal(first.totals.deleted_runs,0);assert.equal(first.totals.pending,1);assert.ok(!JSON.stringify(first).includes('fixture-private-path'));
 assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,1);assert.equal(await readFile(join(root,'keep'),'utf8'),'outside-scope');
});
test('tampered receipt traversal and changed staged files are preserved rather than deleted',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);const original=fs.promises.unlink;
 fs.promises.unlink=async path=>{if(String(path).includes('/cleanup/'+id+'/run/'))throw new Error('stop');return original(path)};syncBuiltinESMExports();
 try{await executeCleanup({data_dir:root})}finally{fs.promises.unlink=original;syncBuiltinESMExports()}
 const file=join(root,'cleanup',id,'receipt.json'),text=await readFile(file,'utf8'),receipt=JSON.parse(text);receipt.items[0].path='../../escape';await writeFile(file,JSON.stringify(receipt));
 const bad=await executeCleanup({data_dir:root});assert.equal(bad.totals.deleted_runs,0);assert.ok(bad.entries.some(e=>e.reason==='invalid_cleanup_record'));
 await writeFile(file,text);await writeFile(join(root,'cleanup',id,'run','records.jsonl'),'changed');const before=await snapshot(join(root,'cleanup',id,'run'));
 const changed=await executeCleanup({data_dir:root});assert.equal(changed.totals.pending,1);assert.equal(outcome(changed,id).reason,'unsafe_entry');assert.deepEqual(await snapshot(join(root,'cleanup',id,'run')),before);
});
test('SIGKILL between run and export renames recovers without restoring or reusing the run ID',async t=>{
 const root=await setup(t),{id}=await run(root);await exportRun(id,{data_dir:root,format:'json'});await age(root,id);
 const script=join(root,'kill-cleanup.mjs');await writeFile(script,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const original=fs.promises.rename;fs.promises.rename=async(a,b)=>{await original(a,b);if(String(b).endsWith('/cleanup/${id}/run')){process.stdout.write('STAGED\\n');await new Promise(()=>{});}};syncBuiltinESMExports();const {executeCleanup}=await import(${JSON.stringify(new URL('../dist/index.js',import.meta.url).href)});await executeCleanup({data_dir:process.argv[2]});`);
 await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[script,root]);let output='',errors='';const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('Cleanup kill timed out: '+errors))},15000);child.stdout.on('data',c=>{output+=c;if(output.includes('STAGED'))child.kill('SIGKILL')});child.stderr.on('data',c=>errors+=c);child.on('error',reject);child.on('close',(_code,signal)=>{clearTimeout(timer);signal==='SIGKILL'&&output.includes('STAGED')?resolve():reject(new Error(errors))})});
 await missing(join(root,'runs',id));assert.ok((await lstat(join(root,'exports',id))).isDirectory());const before=JSON.parse(await readFile(join(root,'cleanup',id,'receipt.json'),'utf8'));assert.equal(before.state,'staging');
 const after=await executeCleanup({data_dir:root});assert.equal(after.status,'completed',JSON.stringify(after));assert.equal(after.totals.deleted_runs,1);assert.ok(!after.entries.some(e=>e.outcome==='protected'&&e.paths.includes('exports/'+id)));await missing(join(root,'exports',id));
 const store=new RunStore(id);await assert.rejects(()=>store.initialize(root,{}),{code:'RESUME_INCOMPATIBLE'});await store.close();
});
test('CLI requires an explicit apply flag, supports a selected run and reports the execution schema',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);const exec=promisify(execFile),args=['dist/cli/index.js','cleanup','--data-dir',root];
 for(const flags of [[],['--dry-run','--apply']])await assert.rejects(()=>exec(process.execPath,[...args,...flags],{encoding:'utf8'}),e=>e.code===2);
 const preview=JSON.parse((await exec(process.execPath,[...args,'--dry-run','--run-id',id],{encoding:'utf8'})).stdout);assert.equal(candidate(preview,id).decision,'candidate');
 const result=JSON.parse((await exec(process.execPath,[...args,'--apply','--run-id',id],{encoding:'utf8'})).stdout);cleanupResultSchema.parse(result);assert.equal(result.totals.deleted_runs,1);await missing(join(root,'runs',id));
});
test('receipt publication failure leaves original data intact and a later apply can start afresh',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);const before=await snapshot(join(root,'runs',id)),original=fs.promises.rename;
 fs.promises.rename=async(a,b)=>{if(String(a).includes('/cleanup/prepare-')&&String(b).endsWith('/cleanup/'+id))throw Object.assign(new Error('disk full fixture'),{code:'ENOSPC'});return original(a,b)};syncBuiltinESMExports();
 let result;try{result=await executeCleanup({data_dir:root})}finally{fs.promises.rename=original;syncBuiltinESMExports()}
 assert.equal(result.status,'partial');assert.equal(result.totals.failed,1);assert.equal(result.totals.deleted_runs,0);await missing(join(root,'cleanup',id));assert.deepEqual(await snapshot(join(root,'runs',id)),before);
 assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,1);
});
test('SIGKILL immediately after publishing the cleanup receipt protects the original run until recovery',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);const script=join(root,'kill-after-receipt.mjs');
 await writeFile(script,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const original=fs.promises.rename;fs.promises.rename=async(a,b)=>{await original(a,b);if(String(a).includes('/cleanup/prepare-')&&String(b).endsWith('/cleanup/${id}')){process.stdout.write('PUBLISHED\\n');await new Promise(()=>{});}};syncBuiltinESMExports();const {executeCleanup}=await import(${JSON.stringify(new URL('../dist/index.js',import.meta.url).href)});await executeCleanup({data_dir:process.argv[2]});`);
 await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[script,root]);let output='',errors='';const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('Receipt kill timed out: '+errors))},15000);child.stdout.on('data',c=>{output+=c;if(output.includes('PUBLISHED'))child.kill('SIGKILL')});child.stderr.on('data',c=>errors+=c);child.on('error',reject);child.on('close',(_code,signal)=>{clearTimeout(timer);signal==='SIGKILL'&&output.includes('PUBLISHED')?resolve():reject(new Error(errors))})});
 assert.ok((await lstat(join(root,'runs',id))).isDirectory());await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json'}),{code:'RESUME_INCOMPATIBLE'});
 const result=await executeCleanup({data_dir:root});assert.equal(result.totals.deleted_runs,1);await missing(join(root,'runs',id));
});
test('a substituted staged directory cannot redirect cleanup or its writer lock outside the recorded tree',async t=>{
 const root=await setup(t),outside=await setup(t),{id}=await run(root);await age(root,id);const original=fs.promises.unlink;
 fs.promises.unlink=async path=>{if(String(path).includes('/cleanup/'+id+'/run/'))throw new Error('stop');return original(path)};syncBuiltinESMExports();
 try{await executeCleanup({data_dir:root})}finally{fs.promises.unlink=original;syncBuiltinESMExports()}
 const staged=join(root,'cleanup',id,'run'),saved=join(outside,'run');await fs.promises.rename(staged,saved);await symlink(saved,staged);const before=await snapshot(saved);
 const result=await executeCleanup({data_dir:root});assert.equal(result.totals.deleted_runs,0);assert.equal(result.totals.pending,1);assert.equal(outcome(result,id).reason,'unsafe_entry');assert.deepEqual(await snapshot(saved),before);
});
test('a completed receipt with unexpected remaining content is invalid and never deletes that content',async t=>{
 const root=await setup(t),{id}=await run(root);await age(root,id);assert.equal((await executeCleanup({data_dir:root})).totals.deleted_runs,1);
 const unexpected=join(root,'cleanup',id,'run');await mkdir(unexpected);await writeFile(join(unexpected,'keep'),'preserve');const before=await snapshot(unexpected);
 const result=await executeCleanup({data_dir:root});assert.equal(result.totals.deleted_runs,0);assert.ok(result.entries.some(e=>e.reason==='invalid_cleanup_record'));assert.deepEqual(await snapshot(unexpected),before);
});
test('failed and cancelled terminal runs are eligible while their source limits remain enforced',async t=>{
 const root=await setup(t);
 for(const mode of ['failed','cancelled']){
  const cancel=new AbortController();let last,id;
  for await(const event of collect({schema_version:'4',source_id:'fixture',seed_urls:mode==='failed'?[site.base+'/invalid']:[site.base+'/ok',site.base+'/query?id=next']},{data_dir:root,source:source({retention:{source_max_days:0}}),signal:cancel.signal})){
   id??=event.run_id;if(mode==='cancelled'&&event.type==='record_committed')cancel.abort();if(event.type==='run_finished')last=event.data;
  }
  assert.equal(last.lifecycle_state,mode);assert.equal(last.resumable,false);assert.equal((await executeCleanup({data_dir:root,run_ids:[id]})).totals.deleted_runs,1);
 }
});
