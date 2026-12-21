import {test,before,after} from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,readdir,lstat,utimes,mkdir,symlink,unlink,link,rename} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {collect,resume,exportRun,planCleanup,cleanupSchema,readRun} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';import {feedFixture,feedSource} from './feed-fixture.mjs';
let root,site;
before(async()=>{root=await mkdtemp(join(tmpdir(),'collector-cleanup-'));site=await feedFixture();});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
async function run(options={}){const events=[];for await(const e of collect({schema_version:'4',source_id:'feed-fixture',seed_urls:[site.base+'/rss',site.base+'/atom']},{source:feedSource(),data_dir:root,...options}))events.push(e);return events[0].run_id;}
async function touchTree(path,date){const info=await lstat(path);if(info.isDirectory())for(const name of await readdir(path))await touchTree(join(path,name),date);await utimes(path,date,date);}
async function age(id,days=20){const date=new Date(Date.now()-days*86400000);const db=new DatabaseSync(join(root,'runs',id,'run.sqlite'));const row=db.prepare("SELECT value FROM meta WHERE key='lifecycle'").get();const lifecycle=JSON.parse(row.value);lifecycle.finished_at=date.toISOString();db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(lifecycle));
 // Both copies of the terminal summary are committed in the same transaction.
 db.prepare("UPDATE events SET json=json_set(json,'$.data.finished_at',?) WHERE seq=(SELECT MAX(seq) FROM events)").run(date.toISOString());
 db.close();await touchTree(join(root,'runs',id),date);try{await touchTree(join(root,'exports',id),date);}catch(e){if(e.code!=='ENOENT')throw e;}}
async function snapshot(path){const out={};async function walk(p,rel){const s=await lstat(p);out[rel]={mode:s.mode,mtime:s.mtimeMs,size:s.size,kind:s.isSymbolicLink()?'link':s.isDirectory()?'dir':'file'};if(s.isFile())out[rel].hash=createHash('sha256').update(await readFile(p)).digest('hex');if(s.isDirectory())for(const n of await readdir(p))await walk(join(p,n),rel+'/'+n);}await walk(path,'');return out;}
const entry=(report,id)=>report.entries.find(e=>e.run_id===id);
test('preview groups expired terminal journals with exports, calculates bytes and changes no files',async()=>{
 const id=await run();await exportRun(id,{data_dir:root,format:'json'});await age(id);const before=await snapshot(root),report=await planCleanup({data_dir:root}),e=entry(report,id);
 cleanupSchema.parse(report);assert.equal(e.decision,'candidate');assert.equal(e.reason,'expired');assert.deepEqual(e.paths,['runs/'+id,'exports/'+id]);assert.ok(e.files>4);assert.ok(e.bytes>0);assert.ok(report.totals.estimated_reclaimable_bytes>=e.bytes);
 let total=0;for(const [p,s] of Object.entries(before))if(s.kind==='file'&&e.paths.some(target=>p.startsWith('/'+target+'/')))total+=s.size;assert.equal(e.bytes,total);assert.deepEqual(await snapshot(root),before);
});
test('recent exports protect an old terminal run; retention uses the newest data timestamp',async()=>{
 const id=await run();await age(id);assert.equal(entry(await planCleanup({data_dir:root}),id).decision,'candidate');await exportRun(id,{data_dir:root,format:'jsonl'});
 const e=entry(await planCleanup({data_dir:root}),id);assert.equal(e.decision,'protected');assert.equal(e.reason,'not_expired');assert.ok(Date.parse(e.eligible_after)>Date.now());
});
test('default and explicit retention preserve new results and honor a longer duration',async()=>{
 const id=await run();assert.equal(entry(await planCleanup({data_dir:root}),id).reason,'not_expired');await age(id,10);
 assert.equal(entry(await planCleanup({data_dir:root}),id).decision,'candidate');assert.equal(entry(await planCleanup({data_dir:root,retain_days:30}),id).reason,'not_expired');
});
test('active writer and paused run are protected, and preview does not prevent later resume',async()=>{
 const pause=new AbortController();let id;
 for await(const e of collect({schema_version:'4',source_id:'feed-fixture',seed_urls:[site.base+'/rss',site.base+'/atom']},{source:feedSource(),data_dir:root,pause_signal:pause.signal})){
  id??=e.run_id;if(e.type==='record_committed'){assert.equal(entry(await planCleanup({data_dir:root,retain_days:0}),id).reason,'busy');pause.abort();}
 }
 const before=await readRun(id,{data_dir:root}),report=await planCleanup({data_dir:root,retain_days:0});assert.equal(entry(report,id).reason,'active_or_resumable');assert.deepEqual(await readRun(id,{data_dir:root}),before);
 let end;for await(const e of resume(id,{data_dir:root}))end=e;assert.equal(end.data.status,'success');
});
test('a completed run being exported is protected by its existing writer lock',async()=>{
 const id=await run();await age(id);const store=new RunStore(id);await store.openForExport(root);
 try{assert.equal(entry(await planCleanup({data_dir:root}),id).reason,'busy');}finally{await store.close();}
 // A write lock can refresh journal-directory timestamps; re-age before testing expiry again.
 assert.notEqual(entry(await planCleanup({data_dir:root}),id).reason,'busy');await age(id);
 assert.equal(entry(await planCleanup({data_dir:root}),id).decision,'candidate');
});
test('incompatible and missing journals are protected without creating lock or database files',async()=>{
 const id=await run();await age(id);const db=new DatabaseSync(join(root,'runs',id,'run.sqlite'));db.prepare("UPDATE meta SET value='3' WHERE key='format'").run();db.close();
 const missing=randomUUID();await mkdir(join(root,'runs',missing));const before=await snapshot(root),report=await planCleanup({data_dir:root,retain_days:0});
 assert.equal(entry(report,id).reason,'invalid_journal');assert.equal(entry(report,missing).reason,'invalid_journal');assert.deepEqual(await snapshot(root),before);
});
test('session folders, unknown entries and orphan exports are preserved without recursive inspection',async()=>{
 await mkdir(join(root,'sessions'),{recursive:true});await writeFile(join(root,'sessions','private.json'),'fixture-session');const orphan=randomUUID();await mkdir(join(root,'exports',orphan));await writeFile(join(root,'exports',orphan,'result.json'),'[]');
 await writeFile(join(root,'notes.txt'),'keep');const report=await planCleanup({data_dir:root,retain_days:0});
 for(const p of ['sessions','notes.txt','exports/'+orphan])assert.ok(report.entries.some(e=>e.paths.includes(p)&&e.decision==='protected'));assert.ok(!JSON.stringify(report).includes('fixture-session'));
});
test('symlinks inside a terminal run or its exports are never followed or proposed',async()=>{
 const outside=await mkdtemp(join(tmpdir(),'collector-outside-'));await writeFile(join(outside,'keep.txt'),'untouched');const id=await run();await age(id);
 await symlink(outside,join(root,'runs',id,'linked'));const before=await snapshot(outside);assert.equal(entry(await planCleanup({data_dir:root,retain_days:0}),id).reason,'unsafe_entry');assert.deepEqual(await snapshot(outside),before);
 await unlink(join(root,'runs',id,'linked'));await symlink(outside,join(root,'exports',id));assert.equal(entry(await planCleanup({data_dir:root,retain_days:0}),id).reason,'unsafe_entry');assert.deepEqual(await snapshot(outside),before);await rm(outside,{recursive:true});
});
test('bounded scanning reports incomplete coverage; invalid options and cancellation are explicit',async()=>{
 const limited=await planCleanup({data_dir:root,max_entries:1});assert.equal(limited.scan_complete,false);assert.ok(limited.scanned_entries<=1);assert.equal(limited.totals.candidates,0);
 for(const options of [{retain_days:-1},{retain_days:NaN},{max_entries:0},{max_entries:Infinity}])await assert.rejects(()=>planCleanup({data_dir:root,...options}),{code:'CONFIG_INVALID'});
 const cancel=new AbortController();cancel.abort();await assert.rejects(()=>planCleanup({data_dir:root,signal:cancel.signal}),{code:'CANCELLED'});
 const missing=join(root,'does-not-exist');await assert.rejects(()=>planCleanup({data_dir:missing}),{code:'STORAGE_ERROR'});await assert.rejects(()=>lstat(missing),{code:'ENOENT'});
});
test('CLI requires an explicit cleanup mode, returns structured preview and uses exit 3 for incomplete scanning',async()=>{
 const exec=promisify(execFile),cli=['dist/cli/index.js','cleanup','--data-dir',root];const before=await snapshot(root);
 const valid=await exec(process.execPath,[...cli,'--dry-run'],{encoding:'utf8'});cleanupSchema.parse(JSON.parse(valid.stdout));assert.equal(valid.stderr,'');
 await assert.rejects(()=>exec(process.execPath,cli,{encoding:'utf8'}),e=>e.code===2&&JSON.parse(e.stdout).error.code==='CAPABILITY_UNAVAILABLE');
 await assert.rejects(()=>exec(process.execPath,[...cli,'--dry-run','--max-entries','1'],{encoding:'utf8'}),e=>e.code===3&&JSON.parse(e.stdout).scan_complete===false);
 assert.deepEqual(await snapshot(root),before);
});


test('hard-linked files and a symlinked exports root protect all affected runs',async()=>{
 const outside=await mkdtemp(join(tmpdir(),'collector-cleanup-boundary-'));await writeFile(join(outside,'keep'),'outside');const id=await run();await age(id);
 const alias=join(root,'runs',id,'hard-link');await link(join(outside,'keep'),alias);
 assert.equal(entry(await planCleanup({data_dir:root,retain_days:0}),id).reason,'unsafe_entry');await unlink(alias);
 await rename(join(root,'exports'),join(root,'saved-exports'));await symlink(outside,join(root,'exports'));
 try{const before=await snapshot(outside),report=await planCleanup({data_dir:root,retain_days:0});assert.equal(report.totals.candidates,0);assert.equal(entry(report,id).reason,'unsafe_entry');assert.deepEqual(await snapshot(outside),before);}
 finally{await unlink(join(root,'exports'));await rename(join(root,'saved-exports'),join(root,'exports'));await rm(outside,{recursive:true});}
});
