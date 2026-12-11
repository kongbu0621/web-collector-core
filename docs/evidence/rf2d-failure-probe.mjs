// Independent RF2c/RF2d comparison, local resources only. The doctor fallback
// releases a deliberately blocked mock after 100 ms; that is test cleanup, not
// a product timeout or successful demonstration of the baseline close order.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {readFile,mkdtemp,rm,readdir} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {syncBuiltinESMExports,createRequire} from 'node:module';
const root=process.argv[2];assert.ok(root&&isAbsolute(root));
const load=path=>import(pathToFileURL(join(root,'dist',path)));
const [{readBoundedFile},{syncDirectory},{SessionStore},{validateConfig,CollectorError,capabilities},{BrowserRequestGate},{GuardProxy}]=await Promise.all([load('storage/bounded-file.js'),load('storage/run-store.js'),load('storage/session-store.js'),load('index.js'),load('backends/request-gate.js'),load('backends/guard-proxy.js')]);
const runtime=JSON.parse(await readFile(join(root,'package.json'))).version,after=runtime==='0.1.0-rf2d';assert.ok(after||runtime==='0.1.0-rf2c');
const result={status:'PASS',runtime},originalOpen=fs.promises.open;
const storage=()=>new CollectorError('STORAGE_ERROR','probe-primary','Classified fixture failure.');
try{
 for(const kind of ['bounded','directory']){
  fs.promises.open=async()=>({stat:async()=>{throw storage();},sync:async()=>{throw storage();},close:async()=>{throw new Error('private-fixture-close');}});syncBuiltinESMExports();
  const error=await (kind==='bounded'?readBoundedFile('/fixture',10):syncDirectory('/fixture')).catch(e=>e);
  result[kind]={code:error.code??null,leaked_raw_error:error.message.includes('private-fixture'),cause_count:error.cause?.errors.length??0};
 }
}finally{fs.promises.open=originalOpen;syncBuiltinESMExports();}
const data=await mkdtemp(join(tmpdir(),'collector-rf2d-baseline-'));
const source=validateConfig({schema_version:'4',source_id:'probe',allowed_hosts:['127.0.0.1'],session_ref:'saved',extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']}});
const stateFile=join(data,'sessions','probe','impit','saved','state.json'),saved=new SessionStore();
try{
 await saved.open(data,source,'impit','fixture');saved.state={marker:'preserved'};await saved.save();await saved.close();const before=await readFile(stateFile);
 fs.promises.open=async(...args)=>{const file=await originalOpen(...args);if(String(args[0])===stateFile){const close=file.close.bind(file);file.close=async()=>{await close();throw Object.assign(new Error('private-fixture-close'),{code:'ENOENT'});};}return file;};syncBuiltinESMExports();
 const read=new SessionStore();let accepted=false,failure;
 try{await read.open(data,source,'impit','fixture');accepted=true;}catch(error){failure=error;}finally{await read.close();fs.promises.open=originalOpen;syncBuiltinESMExports();}
 result.session_read={accepted,marker:read.state.marker??null,code:failure?.code??null};assert.deepEqual(await readFile(stateFile),before);
 const write=new SessionStore();await write.open(data,source,'impit','fixture');let closes=0;
 fs.promises.open=async(...args)=>{const file=await originalOpen(...args);if(String(args[0]).endsWith('.tmp')){const close=file.close.bind(file);file.close=async()=>{closes++;await close();throw new Error('private-fixture-close');};}return file;};syncBuiltinESMExports();
 let error;try{await write.save();}catch(failure){error=failure;}finally{fs.promises.open=originalOpen;syncBuiltinESMExports();await write.close();}
 result.temporary={close_calls:closes,code:error?.code??null,remaining:(await readdir(join(data,'sessions','probe','impit','saved'))).filter(n=>n.endsWith('.tmp')).length};assert.deepEqual(await readFile(stateFile),before);
}finally{fs.promises.open=originalOpen;syncBuiltinESMExports();await saved.close();await rm(data,{recursive:true,force:true});}
const manifestPath=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;assert.ok(manifestPath);
const manifest=JSON.parse(await readFile(manifestPath)),lock=JSON.parse(await readFile(join(root,'browsers.lock.json'))),require=createRequire(join(root,'package.json')),{chromium}=require('playwright');
const originals={launch:chromium.launch,realpath:fs.promises.realpath,start:GuardProxy.prototype.start,proxyClose:GuardProxy.prototype.close};
const gateMethods=['prepare','attach','bind','idle','unbind','close'],gateOriginal=Object.fromEntries(gateMethods.map(name=>[name,BrowserRequestGate.prototype[name]]));
let gate,browserClosed=false,unbindBeforeBrowser=false;const watchdogs=[];
chromium.launch=async()=>({version:()=>lock.builds[manifest.chromium.build].version,close:async()=>{browserClosed=true;},newContext:async()=>({close:async()=>{},newPage:async()=>({close:async()=>{},goto:async()=>{await gate.authorize({url:'http://collector-doctor.invalid/guard-probe'});}})})});
fs.promises.realpath=async path=>{if(String(path)===manifest.camoufox?.directory)throw new Error('Skip unrelated backend in comparison');return originals.realpath(path);};syncBuiltinESMExports();
GuardProxy.prototype.start=async function(){this.url='http://127.0.0.1:1';};GuardProxy.prototype.close=async()=>{};
BrowserRequestGate.prototype.prepare=async function(){gate=this;};BrowserRequestGate.prototype.attach=async()=>{};BrowserRequestGate.prototype.bind=async()=>{};BrowserRequestGate.prototype.idle=async()=>{};
BrowserRequestGate.prototype.unbind=async function(){if(this.backend==='chromium'&&!browserClosed){unbindBeforeBrowser=true;await new Promise(resolve=>watchdogs.push(setTimeout(resolve,100)));}};
BrowserRequestGate.prototype.close=async function(){await this.unbind();};
try{await capabilities({browser_manifest:manifestPath});result.doctor={unbind_before_browser:unbindBeforeBrowser,browser_closed:browserClosed};}
finally{for(const timer of watchdogs)clearTimeout(timer);chromium.launch=originals.launch;fs.promises.realpath=originals.realpath;syncBuiltinESMExports();GuardProxy.prototype.start=originals.start;GuardProxy.prototype.close=originals.proxyClose;for(const name of gateMethods)BrowserRequestGate.prototype[name]=gateOriginal[name];}
for(const kind of ['bounded','directory'])assert.deepEqual(result[kind],{code:after?'STORAGE_ERROR':null,leaked_raw_error:!after,cause_count:after?2:0});
assert.deepEqual(result.session_read,{accepted:!after,marker:null,code:after?'STORAGE_ERROR':null});
assert.deepEqual(result.temporary,{close_calls:after?1:2,code:'STORAGE_ERROR',remaining:0});
assert.deepEqual(result.doctor,{unbind_before_browser:!after,browser_closed:true});
console.log(JSON.stringify(result,null,2));
