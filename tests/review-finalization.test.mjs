import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BasicCrawler} from '@crawlee/basic';
import {FileSystemStorageBackend} from '@crawlee/fs-storage';
import {collect,resume,readRun,exportRun,validateConfig} from '../dist/index.js';
import {RunStore,probeDataDirectory} from '../dist/storage/run-store.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {ImpitBackend} from '../dist/backends/impit.js';
import {BrowserBackend} from '../dist/backends/browser.js';
import {TimeBudget} from '../dist/core/time-budget.js';
import {fixture,source} from './fixture.mjs';

async function setup(t){
 const root=await mkdtemp(join(tmpdir(),'collector-finalization-')),site=await fixture();
 t.after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
 const config=source({respect_robots_txt:false,limits:{min_interval_ms:0}});
 const request={schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']};
 return {root,site,config,request};
}
async function completed(t){const f=await setup(t),events=[];for await(const e of collect(f.request,{source:f.config,data_dir:f.root}))events.push(e);assert.equal(events.at(-1).data.status,'success');return {...f,id:events[0].run_id};}
async function paused(t){
 const f=await setup(t),events=await Array.fromAsync(collect(f.request,{source:f.config,data_dir:f.root,pause_signal:AbortSignal.abort()}));
 assert.equal(events.at(-1).type,'run_paused');
 return {...f,id:events[0].run_id};
}
const fault=()=>Object.assign(new Error('private fixture close failure'),{code:'EIO'});

test('backend teardown failure still finalizes time and releases the run for recovery',async t=>{
 const {root,site,config,request}=await setup(t),close=ImpitBackend.prototype.close,finish=TimeBudget.prototype.finish,check=TimeBudget.prototype.check;
 const budgets=new Set(),events=[];let finished=0;
 TimeBudget.prototype.check=function(){budgets.add(this);return check.call(this);};
 TimeBudget.prototype.finish=function(){finished++;return finish.call(this);};
 ImpitBackend.prototype.close=async function(){await close.call(this);throw fault();};
 try{
  await assert.rejects(async()=>{for await(const e of collect(request,{source:config,data_dir:root}))events.push(e);},{code:'INTERNAL_ERROR'});
  assert.ok(finished>0,'Teardown failure must not leave the run timer active');
  assert.ok(!events.some(e=>e.type==='run_finished'));
 }finally{
  ImpitBackend.prototype.close=close;TimeBudget.prototype.finish=finish;TimeBudget.prototype.check=check;
  // The unfixed baseline leaves an interval alive. Close it even when the
  // assertion fails, so baseline reproduction itself cannot hang the test host.
  for(const budget of budgets)try{finish.call(budget);}catch{}
 }
 const id=events[0].run_id,hits=site.hits.length,state=await readRun(id,{data_dir:root});assert.equal(state.counts.records,1);
 let end;for await(const e of resume(id,{data_dir:root}))end=e;
 assert.equal(end.data.status,'success');assert.equal(end.data.counts.attempts,1);assert.equal(site.hits.length,hits);
});

test('a CLI-hosted SDK process exits naturally after backend teardown fails',async t=>{
 const root=await mkdtemp(join(tmpdir(),'collector-finalization-child-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const script=`import {collect} from './dist/index.js';
import {ImpitBackend} from './dist/backends/impit.js';
import {fixture,source} from './tests/fixture.mjs';
const site=await fixture(),close=ImpitBackend.prototype.close;let code,id,terminal=false;
ImpitBackend.prototype.close=async function(){await close.call(this);throw new Error('Fixture close failure');};
try{for await(const e of collect({schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']},{source:source({respect_robots_txt:false,limits:{min_interval_ms:0}}),data_dir:process.argv[1]})){id=e.run_id;terminal ||= e.type==='run_finished';}}
catch(error){code=error.code;}finally{await site.close();}
console.log(JSON.stringify({code,id,terminal}));`;
 const result=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,root],{encoding:'utf8',timeout:5000,killSignal:'SIGKILL'});
 const outcome=JSON.parse(result.stdout);assert.equal(outcome.code,'INTERNAL_ERROR');assert.equal(outcome.terminal,false);
 const state=await readRun(outcome.id,{data_dir:root});assert.equal(state.counts.records,1);
 assert.equal((await exportRun(outcome.id,{data_dir:root,format:'json'})).records,1);
});

test('a short read transaction cannot abort an active journal writer',async t=>{
 const {root,config,request}=await setup(t),iterator=collect(request,{source:config,data_dir:root});
 const first=await iterator.next(),id=first.value.run_id;
 const child=spawn(process.execPath,['--input-type=module','-e',`import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(process.argv[1],{readOnly:true});
// Match readRun's bounded wait when a commit is already in progress.
db.exec('PRAGMA busy_timeout=250; BEGIN');db.prepare('SELECT count(*) AS n FROM meta').get();
console.log('ready');setTimeout(()=>db.close(),150);`,join(root,'runs',id,'run.sqlite')],{stdio:['ignore','pipe','pipe']});
 let readerError='';
 child.stderr.setEncoding('utf8').on('data',chunk=>{readerError+=chunk;});
 const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
 const guard=setTimeout(()=>child.kill('SIGKILL'),5000);
 try{
  await new Promise((resolve,reject)=>{child.stdout.once('data',data=>String(data).includes('ready')?resolve():reject(new Error('Reader failed to acquire its snapshot')));child.once('error',reject);child.once('close',code=>reject(new Error('Reader exited before ready: '+code+' '+readerError.trim())));});
  const events=[];for await(const event of iterator)events.push(event);
  assert.equal(events.at(-1).data.status,'success');assert.equal(events.at(-1).data.counts.attempts,1);
  assert.equal(events.at(-1).data.counts.records,1);assert.equal((await exited).code,0);
 }finally{clearTimeout(guard);await iterator.return();child.kill('SIGKILL');await exited;}
});

test('inspection releases its snapshot before a queued same-process journal write',async t=>{
 const {root,id}=await completed(t),db=new DatabaseSync(join(root,'runs',id,'run.sqlite')),inspect=RunStore.prototype.inspect;
 db.exec('PRAGMA busy_timeout=1000');let queued,result;
 RunStore.prototype.inspect=function(){
  const state=inspect.call(this);
  queued=new Promise(resolve=>queueMicrotask(()=>{
   try{db.prepare("INSERT OR REPLACE INTO meta VALUES('fixture-probe','1')").run();result='committed';}
   catch(error){result={code:error.code,errcode:error.errcode};}resolve();
  }));return state;
 };
 try{await readRun(id,{data_dir:root});await queued;assert.equal(result,'committed','A queued writer must not block the same thread that still needs to release its read snapshot');}
 finally{RunStore.prototype.inspect=inspect;db.close();}
});

test('crawler destruction failure does not skip storage teardown or publish success',async t=>{
 const {root,config,request}=await setup(t),destroy=BasicCrawler.prototype.destroy,teardown=FileSystemStorageBackend.prototype.teardown;
 let storageClosed=0,destroyFailed=false;const events=[];
 BasicCrawler.prototype.destroy=async function(){await destroy.call(this);destroyFailed=true;throw fault();};
 FileSystemStorageBackend.prototype.teardown=async function(){if(destroyFailed)storageClosed++;return teardown.call(this);};
 try{
  await assert.rejects(async()=>{for await(const e of collect(request,{source:config,data_dir:root}))events.push(e);},{code:'INTERNAL_ERROR'});
  assert.ok(storageClosed>0,'Storage must be finalized even if crawler destruction fails');assert.ok(!events.some(e=>e.type==='run_finished'));
 }finally{BasicCrawler.prototype.destroy=destroy;FileSystemStorageBackend.prototype.teardown=teardown;}
 let end;for await(const e of resume(events[0].run_id,{data_dir:root}))end=e;assert.equal(end.data.status,'success');
});

for(const stage of ['unbind','proxy'])test('browser '+stage+' failure still attempts browser close and releases addon and session resources',async t=>{
 const {root,config}=await setup(t),sourceConfig=validateConfig({...config,session_ref:'finalization'});
 const policy=new ImpitBackend(sourceConfig),backend=new BrowserBackend(sourceConfig,{backend:'camoufox',version:'fixture'},policy,root);
 await backend.gate.prepare();const addon=backend.gate.addonDirectory;
 await backend.session.open(root,sourceConfig,'camoufox','fixture');
 let browserClosed=false;backend.generation.browser=backend.generation.processes.own('fixture-browser',{close:async()=>{browserClosed=true;}},browser=>browser.close());
 const unbind=backend.gate.unbind.bind(backend.gate),proxyClose=backend.proxy.close.bind(backend.proxy);
 if(stage==='unbind')backend.gate.unbind=async()=>{throw fault();};else backend.proxy.close=async()=>{await proxyClose();throw fault();};
 try{
  await assert.rejects(()=>backend.close());assert.equal(browserClosed,true);
  await assert.rejects(()=>readdir(addon),{code:'ENOENT'});
  const other=new SessionStore();try{await other.open(root,sourceConfig,'camoufox','fixture');}finally{await other.close();}
 }finally{backend.gate.unbind=unbind;backend.proxy.close=proxyClose;await backend.close().catch(()=>{});await backend.session.close();await policy.close();}
});

test('export cancellation during final file sync stops publication and releases the writer lock',async t=>{
 const {root,id}=await completed(t),cancel=new AbortController(),original=fs.promises.open;
 fs.promises.open=async(...args)=>{const file=await original(...args);if(String(args[0]).startsWith(join(root,'exports'))&&String(args[0]).endsWith('.tmp')){const sync=file.sync.bind(file);file.sync=async()=>{await sync();cancel.abort();};}return file;};syncBuiltinESMExports();
 try{await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json',signal:cancel.signal}),{code:'CANCELLED'});}
 finally{fs.promises.open=original;syncBuiltinESMExports();}
 assert.deepEqual(await readdir(join(root,'exports',id)),[]);assert.equal((await exportRun(id,{data_dir:root,format:'json'})).records,1);
});

test('export file close failure is sanitized and still removes its temporary file and releases the run lock',async t=>{
 const {root,id}=await completed(t),original=fs.promises.open,openStore=RunStore.prototype.openForExport,held=new Set();
 RunStore.prototype.openForExport=async function(...args){held.add(this);return openStore.apply(this,args);};
 fs.promises.open=async(...args)=>{const file=await original(...args);if(String(args[0]).startsWith(join(root,'exports'))&&String(args[0]).endsWith('.tmp')){const close=file.close.bind(file);file.close=async()=>{await close();throw fault();};}return file;};syncBuiltinESMExports();
 try{
  await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json'}),e=>{assert.equal(e.code,'STORAGE_ERROR');assert.ok(!e.message.includes('private fixture'));return true;});
  assert.deepEqual(await readdir(join(root,'exports',id)),[]);
  fs.promises.open=original;syncBuiltinESMExports();assert.equal((await exportRun(id,{data_dir:root,format:'json'})).records,1);
 }finally{fs.promises.open=original;syncBuiltinESMExports();RunStore.prototype.openForExport=openStore;for(const store of held)await store.close();}
});

for(const operation of ['snapshot','rebuild','session','probe'])test(operation+' close failure still removes its own temporary file and reports a storage error',async t=>{
 const {root,id,config}=await (operation==='snapshot'||operation==='rebuild'?paused(t):completed(t)),store=new RunStore(id),session=new SessionStore();let directory,invoke,injected=false;
 if(operation==='session'){await session.open(root,validateConfig({...config,session_ref:'save'}),'impit','fixture');await session.save();directory=join(root,'sessions','fixture','impit','save');invoke=()=>session.save();}
 else if(operation==='probe'){directory=root;invoke=()=>probeDataDirectory(root);}
 else{await store.reopen(root);if(operation==='snapshot')await store.repairOutputs();directory=join(root,'runs',id);invoke=operation==='snapshot'?()=>store.snapshot('state.json',{probe:true}):()=>store.repairOutputs();}
 const before=await readdir(directory),original=fs.promises.open;
 fs.promises.open=async(...args)=>{const file=await original(...args);if(String(args[0]).startsWith(directory+'/')&&(String(args[0]).endsWith('.tmp')||String(args[0]).includes('/.write-probe-'))){const close=file.close.bind(file);file.close=async()=>{await close();injected=true;throw fault();};}return file;};syncBuiltinESMExports();
 try{await assert.rejects(invoke,{code:'STORAGE_ERROR'});assert.ok(injected);assert.deepEqual(await readdir(directory),before);}
 finally{fs.promises.open=original;syncBuiltinESMExports();await session.close();await store.close();}
});

for(const operation of ['export','snapshot','session','probe'])test(operation+' exclusive-open collision never deletes a file it did not create',async t=>{
 const {root,id,config}=await (operation==='snapshot'?paused(t):completed(t)),store=new RunStore(id),session=new SessionStore(),original=fs.promises.open;let invoke,collision;
 if(operation==='session'){await session.open(root,validateConfig({...config,session_ref:'collision'}),'impit','fixture');invoke=()=>session.save();}
 else if(operation==='probe')invoke=()=>probeDataDirectory(root);
 else if(operation==='export')invoke=()=>exportRun(id,{data_dir:root,format:'json'});
 else{await store.reopen(root);await store.repairOutputs();invoke=()=>store.snapshot('state.json',{probe:true});}
 // Create the colliding file, then let the real exclusive open report EEXIST.
 fs.promises.open=async(...args)=>{const path=String(args[0]);if((args[1]==='wx'||args[1]==='wx+')&&path.startsWith(root+'/')&&(path.endsWith('.tmp')||path.includes('/.write-probe-'))){collision=path;const other=await original(...args);await other.writeFile('pre-existing fixture');await other.close();}return original(...args);};syncBuiltinESMExports();
 try{await assert.rejects(invoke,{code:'STORAGE_ERROR'});assert.equal(await readFile(collision,'utf8'),'pre-existing fixture');}
 finally{fs.promises.open=original;syncBuiltinESMExports();await session.close();await store.close();}
});
