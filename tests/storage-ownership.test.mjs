import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,rm,readFile,writeFile,lstat,link,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {syncBuiltinESMExports} from 'node:module';
import {setImmediate as tick} from 'node:timers/promises';
import {RunStore} from '../dist/storage/run-store.js';
import {LocalLock} from '../dist/storage/local-lock.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {StorageOwner} from '../dist/storage/storage-owner.js';
import {validateConfig,CollectorError,hash} from '../dist/index.js';
import {discoverySource} from './discovery-fixture.mjs';
const raw=code=>Object.assign(new Error('private-fixture-path'),{code:code??'EIO'});
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
const storage=e=>{assert.equal(e.code,'STORAGE_ERROR');assert.ok(!e.message.includes('private-fixture'));for(const cause of e.cause?.errors??[])assert.ok(cause instanceof CollectorError&&!cause.message.includes('private-fixture'));return true;};
async function setup(t){const root=await mkdtemp(join(tmpdir(),'collector-rf2e-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
function patch(t,object,name,replace){const original=object[name];object[name]=replace(original);syncBuiltinESMExports();t.after(()=>{object[name]=original;syncBuiltinESMExports();});}
const dbPath=db=>String(db.prepare('PRAGMA database_list').get().file);
function config(){
 const frozen={source:validateConfig(discoverySource()),request:{schema_version:'4',source_id:'discovery',seed_urls:['http://127.0.0.1/owned']},source_adapter:null};
 return {...frozen,config_hash:hash(frozen),binding:'fixture'};
}
async function initialized(t,root){const store=new RunStore();await store.initialize(root,config());t.after(()=>store.close().catch(()=>{}));return store;}
async function claim(path){const next=new LocalLock();await next.acquire(path);await next.close();}

for(const same of [false,true])test('held lock rejects duplicate acquisition without replacing owner: same='+same,async t=>{
 const root=await setup(t),path=join(root,'one.sqlite'),lock=new LocalLock();await lock.acquire(path);
 await assert.rejects(lock.acquire(same?path:join(root,'two.sqlite')),storage);
 const contender=new LocalLock();await assert.rejects(contender.acquire(path),{code:'RESUME_INCOMPATIBLE'});
 await lock.close();await contender.acquire(path);await contender.close();
 if(!same)await assert.rejects(lstat(join(root,'two.sqlite')),{code:'ENOENT'});
});
test('lock close shares its result and releases idle SQLite synchronously before a writer',async t=>{
 const root=await setup(t),path=join(root,'lock.sqlite'),lock=new LocalLock();await lock.acquire(path);
 const closing=lock.close();assert.equal(lock.close(),closing);
 const db=new DatabaseSync(path);try{db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');}finally{db.close();}
 await closing;await lock.acquire(path);await lock.close();assert.equal((await lstat(path)).mode&0o777,0o600);
});
test('close joins a delayed lock acquisition and rejects its late success',async t=>{
 const root=await setup(t),path=join(root,'lock.sqlite'),lock=new LocalLock(),entered=deferred(),release=deferred();let closed=false;
 patch(t,fs.promises,'lstat',original=>async(...args)=>{if(String(args[0])===path){entered.resolve();await release.promise;}return original(...args);});
 const acquiring=lock.acquire(path),rejected=assert.rejects(acquiring,storage);await entered.promise;
 const closing=lock.close();assert.equal(closing,lock.close());void closing.then(()=>{closed=true;});await tick();assert.equal(closed,false);
 release.resolve();await rejected;await closing;await claim(path);
});
test('lock initialization and database close failure retain both causes and cannot be retried away',async t=>{
 const root=await setup(t),path=join(root,'lock.sqlite'),lock=new LocalLock();let closes=0;
 patch(t,DatabaseSync.prototype,'exec',original=>function(sql){if(sql.includes('BEGIN EXCLUSIVE'))throw Object.assign(raw(),{errcode:5});return original.call(this,sql);});
 patch(t,DatabaseSync.prototype,'close',original=>function(){closes++;original.call(this);throw raw();});
 await assert.rejects(lock.acquire(path),e=>{storage(e);assert.equal(e.cause.errors.length,2);assert.equal(e.cause.errors[0].code,'RESUME_INCOMPATIBLE');return true;});
 const closing=lock.close();assert.equal(closing,lock.close());await assert.rejects(closing,storage);await assert.rejects(lock.close(),storage);assert.equal(closes,1);
 await assert.rejects(lock.acquire(path),storage);assert.equal(closes,1);
});
test('initial lock file close EEXIST is a storage failure rather than a collision',async t=>{
 const root=await setup(t),path=join(root,'lock.sqlite'),lock=new LocalLock();let closes=0,transactions=0;
 patch(t,fs.promises,'open',original=>async(...args)=>{const file=await original(...args),close=file.close.bind(file);file.close=async()=>{closes++;await close();throw raw('EEXIST');};return file;});
 patch(t,DatabaseSync.prototype,'exec',original=>function(sql){transactions++;return original.call(this,sql);});
 await assert.rejects(lock.acquire(path),storage);await lock.close();assert.equal(closes,1);assert.equal(transactions,0);assert.equal((await lstat(path)).isFile(),true);
});
for(const kind of ['missing','symlink','hardlink','directory'])test('lock rejects '+kind+' without deleting persistent paths',async t=>{
 const root=await setup(t),path=join(root,'lock.sqlite'),target=join(root,'target');await writeFile(target,'fixture');
 if(kind==='symlink')await symlink(target,path);if(kind==='hardlink')await link(target,path);if(kind==='directory')await fs.promises.mkdir(path);
 const lock=new LocalLock();await assert.rejects(lock.acquire(path,false),storage);await lock.close();assert.equal(await readFile(target,'utf8'),'fixture');
 if(kind==='missing')await assert.rejects(lstat(path),{code:'ENOENT'});else await lstat(path);
});
test('storage owner observes reentrant close and continues independent cleanup after failure',async()=>{
 const owner=new StorageOwner(),seen=[];let reentrant;
 owner.resources.defer('first',()=>{reentrant=owner.close();seen.push('first');throw new CollectorError('STORAGE_ERROR','fixture','Close failed.');});
 owner.resources.defer('second',()=>{seen.push('second');});
 const closing=owner.close();assert.equal(closing,reentrant);assert.deepEqual(seen,['first','second']);await assert.rejects(closing,storage);assert.equal(owner.closed,false);
});

for(const stage of ['database-file','database-init','records-open','events-open'])test('RunStore partial '+stage+' failure releases every acquired handle and writer lock',async t=>{
 const root=await setup(t),store=new RunStore(),base=join(root,'runs',store.run_id);const opened=[],closed=[];
 patch(t,fs.promises,'open',original=>async(...args)=>{
  const path=String(args[0]);if((stage==='records-open'&&path===join(base,'records.jsonl'))||(stage==='events-open'&&path===join(base,'events.jsonl')))throw raw();
  const file=await original(...args),close=file.close.bind(file);opened.push(path);file.close=async()=>{closed.push(path);await close();if(stage==='database-file'&&path===join(base,'run.sqlite'))throw raw();};return file;
 });
 patch(t,DatabaseSync.prototype,'exec',original=>function(sql){if(stage==='database-init'&&sql.includes('CREATE TABLE meta'))throw raw();return original.call(this,sql);});
 await assert.rejects(store.initialize(root,config()),storage);await store.close();assert.deepEqual([...closed].sort(),[...opened].sort());await claim(join(base,'writer.sqlite'));await claim(join(root,'maintenance.sqlite'));
 assert.equal((await lstat(join(base,'run.sqlite'))).isFile(),true);
});
test('admission release failure after initialization closes the otherwise successful store',async t=>{
 const root=await setup(t),store=new RunStore();const released=[];
 patch(t,DatabaseSync.prototype,'close',original=>function(){const path=dbPath(this);released.push(path);original.call(this);if(path===join(root,'maintenance.sqlite'))throw raw();});
 await assert.rejects(store.initialize(root,config()),storage);assert.equal(store.db,undefined);assert.equal(store.records,undefined);assert.equal(store.events,undefined);
 assert.ok(released.includes(join(root,'runs',store.run_id,'run.sqlite')));assert.ok(released.includes(join(root,'runs',store.run_id,'writer.sqlite')));await store.close();await claim(join(root,'runs',store.run_id,'writer.sqlite'));
});
test('initialization primary failure and admission close failure preserve classified primary cause',async t=>{
 const root=await setup(t),store=new RunStore(),primary=new CollectorError('CONFIG_INVALID','fixture-primary','Invalid fixture.');
 patch(t,fs.promises,'mkdir',original=>async(...args)=>{if(String(args[0])===join(root,'runs'))throw primary;return original(...args);});
 patch(t,DatabaseSync.prototype,'close',original=>function(){original.call(this);throw raw();});
 await assert.rejects(store.initialize(root,config()),e=>{storage(e);assert.equal(e.cause.errors[0].code,'CONFIG_INVALID');return true;});
});
test('RunStore delayed output acquisition is joined by close without orphaning a handle',async t=>{
 const root=await setup(t),store=new RunStore(),entered=deferred(),release=deferred(),path=join(root,'runs',store.run_id,'records.jsonl');let lateClosed=false,closed=false;
 patch(t,fs.promises,'open',original=>async(...args)=>{const file=await original(...args);if(String(args[0])===path){const close=file.close.bind(file);file.close=async()=>{await close();lateClosed=true;};entered.resolve();await release.promise;}return file;});
 const opening=store.initialize(root,config()),rejected=assert.rejects(opening,storage);await entered.promise;const closing=store.close();assert.equal(closing,store.close());void closing.then(()=>{closed=true;});await tick();assert.equal(closed,false);assert.equal(lateClosed,false);
 release.resolve();await rejected;await closing;assert.equal(lateClosed,true);await claim(join(root,'runs',store.run_id,'writer.sqlite'));
});
test('RunStore close waits for admitted output work before closing files and the journal',async t=>{
 const root=await setup(t),store=await initialized(t,root),entered=deferred(),release=deferred();let closed=false;
 patch(t,fs.promises,'open',original=>async(...args)=>{const file=await original(...args);if(String(args[0]).includes('state.json.')&&String(args[0]).endsWith('.tmp')){const write=file.writeFile.bind(file);file.writeFile=async(...values)=>{entered.resolve();await release.promise;return write(...values);};}return file;});
 const work=store.snapshot('state.json',store.inspect()),rejected=assert.rejects(work,storage);await entered.promise;const closing=store.close();void closing.then(()=>{closed=true;});await tick();assert.equal(closed,false);assert.ok(store.db);
 release.resolve();await rejected;await closing;assert.equal(store.db,undefined);await claim(join(root,'runs',store.run_id,'writer.sqlite'));
});
test('RunStore close failure attempts both files, database and lock once and retains all failures',async t=>{
 const root=await setup(t),store=await initialized(t,root),seen=[];
 for(const name of ['records','events']){const file=store[name],close=file.close.bind(file);file.close=async()=>{seen.push(name);await close();throw raw();};}
 patch(t,DatabaseSync.prototype,'close',original=>function(){seen.push(dbPath(this).endsWith('run.sqlite')?'db':'lock');original.call(this);throw raw();});
 const closing=store.close();assert.equal(closing,store.close());await assert.rejects(closing,e=>{storage(e);assert.equal(e.cause.errors.length,4);return true;});await assert.rejects(store.close(),storage);assert.deepEqual(seen,['records','events','db','lock']);
});
test('duplicate RunStore opening does not release or replace the active run',async t=>{
 const root=await setup(t),store=await initialized(t,root),before=store.inspect();await assert.rejects(store.initialize(root,config()),storage);await assert.rejects(store.reopen(root),storage);assert.deepEqual(store.inspect(),before);
 const other=new LocalLock();await assert.rejects(other.acquire(join(root,'runs',store.run_id,'writer.sqlite')),{code:'RESUME_INCOMPATIBLE'});
 await store.close();await claim(join(root,'runs',store.run_id,'writer.sqlite'));
});
test('repairOutputs rejects a duplicate generation before replacing active append handles',async t=>{
 const root=await setup(t),old=await initialized(t,root);await old.close();const store=new RunStore(old.run_id);await store.reopen(root);await store.repairOutputs();const file=store.records;
 await assert.rejects(store.repairOutputs(),storage);assert.equal(store.records,file);await file.stat();await store.close();
});

for(const method of ['read','retentionInfo'])test(method+' releases its SQLite snapshot before queued same-thread writes',async t=>{
 const root=await setup(t),store=await initialized(t,root);await store.close();const path=join(root,'runs',store.run_id,'run.sqlite'),db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=0');t.after(()=>db.close());
 // retentionInfo needs a valid run_started event; use the stored validated source.
 db.prepare('INSERT INTO events VALUES (?,?)').run(1,JSON.stringify({schema_version:'4',run_id:store.run_id,seq:1,type:'run_started',timestamp:new Date().toISOString(),data:{source_id:'discovery',config_hash:config().config_hash,source_version:config().source.source_version,adapter_version:'rf2d',hash_algorithm:'sha256',normalization_version:'sorted-json-v1',versions:{},lifecycle_state:'running',status:null}}));
 let queued;const writes=[];patch(t,RunStore.prototype,'inspect',original=>function(){const result=original.call(this);queued=new Promise(resolve=>queueMicrotask(()=>{try{db.prepare("INSERT OR REPLACE INTO meta VALUES ('fixture-write','1')").run();writes.push('committed');}catch(error){writes.push(error.code);}resolve();}));return result;});
 await RunStore[method](store.run_id,root);await queued;assert.deepEqual(writes,['committed']);
});
for(const method of ['read','retentionInfo'])test(method+' primary failure plus close failure reports storage without losing primary',async t=>{
 const root=await setup(t),store=await initialized(t,root);await store.close();const path=join(root,'runs',store.run_id,'run.sqlite'),db=new DatabaseSync(path);db.prepare("UPDATE meta SET value='3' WHERE key='format'").run();db.close();let closes=0;
 patch(t,DatabaseSync.prototype,'close',original=>function(){closes++;original.call(this);throw raw();});
 await assert.rejects(RunStore[method](store.run_id,root),e=>{storage(e);assert.equal(e.cause.errors.length,2);if(method==='read')assert.equal(e.cause.errors[0].code,'RESUME_INCOMPATIBLE');return true;});assert.equal(closes,1);
});

for(const stage of ['lstat','session-read'])test('SessionStore close joins '+stage+' and preserves a reusable lock window',async t=>{
 const root=await setup(t),source=validateConfig(discoverySource({session_ref:'owned'})),session=new SessionStore(),entered=deferred(),release=deferred();
 await session.open(root,source,'impit','fixture');session.state={marker:42};await session.save();await session.close();let closed=false;
 patch(t,fs.promises,stage==='lstat'?'lstat':'open',original=>async(...args)=>{const value=await original(...args);if(String(args[0]).endsWith(stage==='lstat'?'writer.sqlite':'state.json')){entered.resolve();await release.promise;}return value;});
 const opening=session.open(root,source,'impit','fixture'),rejected=assert.rejects(opening,storage);await entered.promise;const closing=session.close();assert.equal(closing,session.close());void closing.then(()=>{closed=true;});await tick();assert.equal(closed,false);
 release.resolve();await rejected;await closing;assert.equal(session.lock,undefined);await session.open(root,source,'impit','fixture');assert.deepEqual(session.state,{marker:42});await session.close();
});
test('SessionStore save is joined before its lock is released and state survives reopening',async t=>{
 const root=await setup(t),source=validateConfig(discoverySource({session_ref:'owned'})),session=new SessionStore(),entered=deferred(),release=deferred();await session.open(root,source,'impit','fixture');session.state={saved:true};
 patch(t,fs.promises,'rename',original=>async(...args)=>{entered.resolve();await release.promise;return original(...args);});
 const saving=session.save(),rejected=assert.rejects(saving,storage);await entered.promise;const closing=session.close();await tick();assert.ok(session.lock);release.resolve();await rejected;await closing;
 await session.open(root,source,'impit','fixture');assert.deepEqual(session.state,{saved:true});await session.close();
});
test('SessionStore duplicate opening cannot abandon its active writer',async t=>{
 const root=await setup(t),source=validateConfig(discoverySource({session_ref:'owned'})),session=new SessionStore();await session.open(root,source,'impit','fixture');await assert.rejects(session.open(root,source,'impit','fixture'),storage);
 const other=new SessionStore();await assert.rejects(other.open(root,source,'impit','fixture'),{code:'RESUME_INCOMPATIBLE'});await session.close();await other.open(root,source,'impit','fixture');await other.close();
});
test('SessionStore state read failure and lock close failure retain both errors and do not reopen',async t=>{
 const root=await setup(t),source=validateConfig(discoverySource({session_ref:'owned'})),session=new SessionStore();await session.open(root,source,'impit','fixture');await session.save();await session.close();
 await writeFile(join(root,'sessions','discovery','impit','owned','state.json'),JSON.stringify({schema_version:'1',binding:'changed',state:{}}));
 patch(t,DatabaseSync.prototype,'close',original=>function(){original.call(this);throw raw();});
 await assert.rejects(session.open(root,source,'impit','fixture'),e=>{storage(e);assert.equal(e.cause.errors[0].code,'RESUME_INCOMPATIBLE');return true;});await assert.rejects(session.close(),storage);await assert.rejects(session.open(root,source,'impit','fixture'),storage);assert.equal(session.lock,undefined);
});
for(const method of ['reopen','openForExport'])test(method+' admission close failure cannot leave the journal open',async t=>{
 const root=await setup(t),original=await initialized(t,root);await original.close();const store=new RunStore(original.run_id);let injected=false;
 patch(t,DatabaseSync.prototype,'close',close=>function(){const path=dbPath(this);close.call(this);if(!injected&&path===join(root,'maintenance.sqlite')){injected=true;throw raw();}});
 await assert.rejects(store[method](root),storage);assert.equal(store.db,undefined);await store.close();await claim(join(root,'runs',store.run_id,'writer.sqlite'));
});
test('closing a RunStore before opening rejects admission without creating a run',async t=>{
 const root=await setup(t),store=new RunStore();await store.close();await assert.rejects(store.initialize(root,config()),storage);await assert.rejects(lstat(join(root,'runs',store.run_id)),{code:'ENOENT'});
});
test('concurrent repair reserves a single output generation and releases a partial one',async t=>{
 const root=await setup(t),original=await initialized(t,root);await original.close();const store=new RunStore(original.run_id);await store.reopen(root);const entered=deferred(),release=deferred();let closedRecords=0;
 patch(t,fs.promises,'open',open=>async(...args)=>{
  const path=String(args[0]);
  if(path.endsWith('events.jsonl'))throw raw();
  const file=await open(...args);
  if(path.endsWith('records.jsonl')){
   const close=file.close.bind(file);file.close=async()=>{closedRecords++;await close();};
   entered.resolve();await release.promise;
  }
  return file;
 });
 const repair=store.repairOutputs(),rejected=assert.rejects(repair);await entered.promise;await assert.rejects(store.repairOutputs(),storage);const closing=store.close();release.resolve();await rejected;await closing;assert.equal(closedRecords,1);await claim(join(root,'runs',store.run_id,'writer.sqlite'));
});
test('close immediately after admission rejects queued initialization without touching disk',async t=>{
 const root=await setup(t),store=new RunStore(),opening=store.initialize(root,config());const rejected=assert.rejects(opening,storage);await store.close();await rejected;await assert.rejects(lstat(join(root,'runs',store.run_id)),{code:'ENOENT'});
});
