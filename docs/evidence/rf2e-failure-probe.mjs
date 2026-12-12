// Run from the RF2e checkout; argv[2] selects a separately built target checkout.
// Every probe measures product cleanup before any explicitly labelled fixture
// fallback. Native close injections release the actual resource before throwing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {syncBuiltinESMExports} from 'node:module';
import {join,resolve,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {setImmediate as tick} from 'node:timers/promises';
import {discoverySource} from '../../tests/discovery-fixture.mjs';
assert.ok(isAbsolute(process.argv[2]));const target=resolve(process.argv[2]);
const {LocalLock}=await import(pathToFileURL(join(target,'dist/storage/local-lock.js')));
const {RunStore}=await import(pathToFileURL(join(target,'dist/storage/run-store.js')));
const {validateConfig}=await import(pathToFileURL(join(target,'dist/index.js')));
const root=await mkdtemp(join(tmpdir(),'collector-rf2e-probe-'));
const config=()=>({source:validateConfig(discoverySource()),request:{schema_version:'4',source_id:'discovery',seed_urls:['http://127.0.0.1/fixture']},config_hash:'fixture',binding:'fixture',source_adapter:null});
const raw=code=>Object.assign(new Error('private-fixture-path'),{code:code??'EIO'});
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
const code=async work=>{try{await work();return null;}catch(error){return error.code??'RAW_ERROR';}};
const result={target,probes:{}};
try{
 // Duplicate acquisition used to overwrite the first DatabaseSync reference.
 {
  const lock=new LocalLock(),paths=[join(root,'duplicate-a.sqlite'),join(root,'duplicate-b.sqlite')],handles=[];
  const exec=DatabaseSync.prototype.exec,close=DatabaseSync.prototype.close;
  DatabaseSync.prototype.exec=function(sql){if(sql.includes('BEGIN EXCLUSIVE'))handles.push(this);return exec.call(this,sql);};
  try{
   await lock.acquire(paths[0]);const second_code=await code(()=>lock.acquire(paths[1]));await lock.close();
   const contender=new LocalLock();const first_path_code=await code(()=>contender.acquire(paths[0]));await contender.close();
   result.probes.duplicate_acquisition={second_code,first_path_free_after_close:first_path_code===null};
  }finally{DatabaseSync.prototype.exec=exec;for(const db of handles)try{close.call(db);}catch{}/* fixture fallback AFTER measurement */}
 }
 // Closing while lstat is delayed must join admission and release a late DB.
 {
  const path=join(root,'late.sqlite'),lock=new LocalLock(),entered=deferred(),release=deferred(),stat=fs.promises.lstat;
  fs.promises.lstat=async(...args)=>{if(String(args[0])===path){entered.resolve();await release.promise;}return stat(...args);};syncBuiltinESMExports();
  try{
   const acquiring=code(()=>lock.acquire(path));await entered.promise;let settled=false;
   const closing=Promise.resolve(lock.close()).then(()=>{settled=true;});await tick();const closed_before_acquisition=settled;
   release.resolve();const acquisition_code=await acquiring;await closing;
   const contender=new LocalLock();const contention=await code(()=>contender.acquire(path));await contender.close();
   result.probes.late_acquisition={closed_before_acquisition,acquisition_code,path_free_after_close:contention===null};
  }finally{release.resolve();fs.promises.lstat=stat;syncBuiltinESMExports();await lock.close();}
 }
 // The second close must not erase the first close's failure.
 {
  const store=new RunStore();await store.initialize(root,config());const file=store.records,close=file.close.bind(file);let closes=0;
  file.close=async()=>{closes++;await close();throw raw();};
  const first=await code(()=>store.close()),second=await code(()=>store.close());
  result.probes.repeated_close={first,second,native_file_close_calls:closes};
 }
 // A maintenance close failure after opening must close the persistent owner.
 {
  const store=new RunStore(),close=DatabaseSync.prototype.close;
  DatabaseSync.prototype.close=function(){const path=String(this.prepare('PRAGMA database_list').get().file);close.call(this);if(path===join(root,'maintenance.sqlite'))throw raw();};
  try{
   const opening_code=await code(()=>store.initialize(root,config()));let journal_open=false;
   try{store.db?.prepare('SELECT 1').get();journal_open=!!store.db;}catch{}
   result.probes.admission_close={opening_code,journal_open_after_rejection:journal_open};
  }finally{DatabaseSync.prototype.close=close;await store.close();/* caller fallback AFTER measurement */}
 }
 // EEXIST belongs to open collision only, never to a failed handle release.
 {
  const path=join(root,'close-eexist.sqlite'),lock=new LocalLock(),open=fs.promises.open;
  fs.promises.open=async(...args)=>{const file=await open(...args),close=file.close.bind(file);file.close=async()=>{await close();throw raw('EEXIST');};return file;};syncBuiltinESMExports();
  try{result.probes.file_close_collision={acquisition_code:await code(()=>lock.acquire(path))};}
  finally{fs.promises.open=open;syncBuiltinESMExports();await lock.close();}
 }
 console.log(JSON.stringify(result,null,2));
}finally{await rm(root,{recursive:true,force:true});}
