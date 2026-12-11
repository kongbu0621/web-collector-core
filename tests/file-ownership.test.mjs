import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
import {setImmediate as tick} from 'node:timers/promises';
import {readBoundedFile,readBoundedUtf8} from '../dist/storage/bounded-file.js';
import {writeAtomicFile,syncDirectory,probeWritableFile} from '../dist/storage/file-resources.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {writeReceipt} from '../dist/storage/cleanup-files.js';
import {CollectorError,validateConfig} from '../dist/index.js';
import {discoverySource} from './discovery-fixture.mjs';
const storage=()=>new CollectorError('STORAGE_ERROR','fixture-primary','Classified storage operation failed.');
const raw=()=>new Error('private-fixture-path');
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
async function setup(t){const root=await mkdtemp(join(tmpdir(),'collector-rf2d-files-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
function patch(t,name,callback){const original=fs.promises[name];fs.promises[name]=callback(original);syncBuiltinESMExports();t.after(()=>{fs.promises[name]=original;syncBuiltinESMExports();});}
function sanitized(error){assert.equal(error.code,'STORAGE_ERROR');assert.ok(!error.message.includes('private-fixture'));if(error.cause)assert.ok(error.cause.errors.every(e=>!e.message.includes('private-fixture')));return true;}

for(const stage of ['stat','read'])test('bounded '+stage+' failure survives handle-close failure with classified causes',async t=>{
 let closes=0;patch(t,'open',()=>async()=>({stat:async()=>{if(stage==='stat')throw storage();return {isFile:()=>true,size:1};},read:async()=>{throw storage();},close:async()=>{closes++;throw raw();}}));
 await assert.rejects(readBoundedFile('/fixture',10),e=>{sanitized(e);assert.equal(e.stage,'fixture-primary');assert.equal(e.cause.errors.length,2);return true;});assert.equal(closes,1);
});
test('bounded input preserves missing-file errno when no handle was obtained',async t=>{
 const root=await setup(t);await assert.rejects(readBoundedFile(join(root,'absent'),100),{code:'ENOENT'});
});
test('bounded input waits for close before exposing bytes or decode failure',async t=>{
 const root=await setup(t),path=join(root,'bytes');await writeFile(path,Buffer.from([255]));const entered=deferred(),release=deferred();let done=false,closes=0;
 patch(t,'open',original=>async(...args)=>{const file=await original(...args),close=file.close.bind(file);file.close=async()=>{closes++;entered.resolve();await release.promise;await close();};return file;});
 const pending=readBoundedUtf8(path,10).finally(()=>{done=true;}),rejected=assert.rejects(pending);await entered.promise;await tick();assert.equal(done,false);release.resolve();await rejected;assert.equal(closes,1);
});
test('directory sync and close failure preserve primary storage cause and close exactly once',async t=>{
 let closes=0;patch(t,'open',()=>async()=>({sync:async()=>{throw storage();},close:async()=>{closes++;throw raw();}}));
 await assert.rejects(syncDirectory('/fixture'),e=>{sanitized(e);assert.equal(e.stage,'fixture-primary');assert.equal(e.cause.errors.length,2);return true;});assert.equal(closes,1);
});
test('directory open errno is preserved; successful sync with failed close is a storage error',async t=>{
 const root=await setup(t);await assert.rejects(syncDirectory(join(root,'absent')),{code:'ENOENT'});
 patch(t,'open',original=>async(...args)=>{const file=await original(...args),close=file.close.bind(file);file.close=async()=>{await close();throw raw();};return file;});
 await assert.rejects(syncDirectory(root),sanitized);
});
for(const stage of ['write','sync','close','rename','directory-sync','directory-close'])test('atomic file ownership across '+stage+' failure',async t=>{
 const root=await setup(t),temp=join(root,'owned.tmp'),target=join(root,'target.json');await writeFile(target,'old');let closes=0,unlinks=0;
 patch(t,'open',original=>async(...args)=>{
  const file=await original(...args),path=String(args[0]),close=file.close.bind(file),sync=file.sync.bind(file);
  if(path===temp){file.close=async()=>{closes++;await close();if(stage==='close')throw raw();};if(stage==='sync')file.sync=async()=>{throw raw();};}
  if(path===root){if(stage==='directory-sync')file.sync=async()=>{throw raw();};if(stage==='directory-close')file.close=async()=>{await close();throw raw();};}
  return file;
 });
 patch(t,'rename',original=>async(...args)=>{if(stage==='rename')throw raw();return original(...args);});
 patch(t,'unlink',original=>async path=>{if(String(path)===temp)unlinks++;return original(path);});
 await assert.rejects(writeAtomicFile(temp,target,async file=>{await file.writeFile('new');if(stage==='write')throw storage();}));
 assert.equal(closes,1);assert.equal(await readFile(target,'utf8'),stage.startsWith('directory-')?'new':'old');
 assert.deepEqual(await readdir(root),['target.json']);assert.equal(unlinks,stage.startsWith('directory-')?0:1);
});
test('atomic preexisting temporary path is never closed, overwritten or removed',async t=>{
 const root=await setup(t),temp=join(root,'other.tmp'),target=join(root,'target');await writeFile(temp,'other owner');await writeFile(target,'old');
 await assert.rejects(writeAtomicFile(temp,target,file=>file.writeFile('new')),{code:'EEXIST'});
 assert.equal(await readFile(temp,'utf8'),'other owner');assert.equal(await readFile(target,'utf8'),'old');
});
test('atomic close failure is shared, unlink still runs, and all classified errors are retained',async t=>{
 const root=await setup(t),temp=join(root,'owned.tmp'),target=join(root,'target');let closes=0,unlinks=0;
 patch(t,'open',original=>async(...args)=>{const file=await original(...args),close=file.close.bind(file);file.close=async()=>{closes++;await close();throw raw();};return file;});
 patch(t,'unlink',()=>async()=>{unlinks++;throw raw();});
 await assert.rejects(writeAtomicFile(temp,target,file=>file.writeFile('new')),e=>{sanitized(e);assert.equal(e.cause.errors.length,3);return true;});assert.equal(closes,1);assert.equal(unlinks,1);assert.deepEqual(await readdir(root),['owned.tmp']);
});
test('atomic delayed close is joined before rename and completion',async t=>{
 const root=await setup(t),temp=join(root,'owned.tmp'),target=join(root,'target');await writeFile(target,'old');const entered=deferred(),release=deferred();let done=false;
 patch(t,'open',original=>async(...args)=>{const file=await original(...args);if(String(args[0])===temp){const close=file.close.bind(file);file.close=async()=>{entered.resolve();await release.promise;await close();};}return file;});
 const pending=writeAtomicFile(temp,target,file=>file.writeFile('new')).then(()=>{done=true;});await entered.promise;await tick();assert.equal(done,false);assert.equal(await readFile(target,'utf8'),'old');release.resolve();await pending;assert.equal(await readFile(target,'utf8'),'new');assert.deepEqual(await readdir(root),['target']);
});
test('write probe unlinks its owned path after success and protects a collision',async t=>{
 const root=await setup(t),path=join(root,'probe');await probeWritableFile(path);assert.deepEqual(await readdir(root),[]);await writeFile(path,'other');await assert.rejects(probeWritableFile(path),{code:'EEXIST'});assert.equal(await readFile(path,'utf8'),'other');
});
test('session reader close ENOENT cannot masquerade as absent state and drop saved cookies',async t=>{
 const root=await setup(t),source=validateConfig(discoverySource({session_ref:'saved'})),saved=new SessionStore();await saved.open(root,source,'impit','fixture');saved.state={marker:'preserved'};await saved.save();await saved.close();
 const path=join(root,'sessions','discovery','impit','saved','state.json'),before=await readFile(path);let closes=0;
 patch(t,'open',original=>async(...args)=>{const file=await original(...args);if(String(args[0])===path){const close=file.close.bind(file);file.close=async()=>{closes++;await close();throw Object.assign(raw(),{code:'ENOENT'});};}return file;});
 const next=new SessionStore();t.after(()=>next.close());await assert.rejects(next.open(root,source,'impit','fixture'),sanitized);assert.equal(closes,1);assert.deepEqual(await readFile(path),before);assert.equal(next.lock,undefined);
});
test('receipt publication shares temporary ownership and preserves previous receipt on failed close',async t=>{
 const root=await setup(t),id='00000000-0000-4000-8000-000000000001',dir=join(root,'cleanup',id);await mkdir(dir,{recursive:true});
 const receipt={schema_version:'1',run_id:id,operation_id:id,state:'completed',created_at:'2026-12-12T00:00:00.000Z',finished_at:'2026-12-12T00:00:00.000Z',source_id:'fixture',snapshot_seq:0,bytes:0,files:0,items:[]};
 await writeReceipt(root,receipt);const before=await readFile(join(dir,'receipt.json'));let closes=0;
 patch(t,'open',original=>async(...args)=>{const file=await original(...args);if(String(args[0]).endsWith('.tmp')){const close=file.close.bind(file);file.close=async()=>{closes++;await close();throw raw();};}return file;});
 await assert.rejects(writeReceipt(root,{...receipt,snapshot_seq:1}),sanitized);assert.equal(closes,1);assert.deepEqual(await readFile(join(dir,'receipt.json')),before);assert.deepEqual(await readdir(dir),['receipt.json']);
});
