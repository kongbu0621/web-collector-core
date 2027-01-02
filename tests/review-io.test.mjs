import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,mkdir,readdir,cp,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {readReceipt,writeReceipt} from '../dist/storage/cleanup-files.js';
import {validateConfig,planCleanup,readRun,exportRun,resume,hash} from '../dist/index.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {source} from './fixture.mjs';
const exec=promisify(execFile),cli='dist/cli/index.js';
async function temp(t){const root=await mkdtemp(join(tmpdir(),'collector-review-io-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
for(const target of ['source','adapters','browser-manifest'])test('CLI promptly rejects a non-regular '+target+' input',{skip:process.platform==='win32'},async t=>{
 const root=await temp(t),fifo=join(root,'input.pipe'),config=join(root,'source.json');await exec('mkfifo',[fifo]);
 await writeFile(config,JSON.stringify(source({extraction:{adapter:'plugin',id:'fixture',version:'1',options:{}}})));
 const args=target==='source'?['validate','--source',fifo]:target==='adapters'?['validate','--source',config,'--adapters',fifo]:['doctor','--browser-manifest',fifo];
 await assert.rejects(()=>exec(process.execPath,[cli,...args],{encoding:'utf8',timeout:3500,killSignal:'SIGKILL'}),e=>{
  assert.equal(e.killed,false,'Local input must be rejected without a process timeout');assert.equal(e.code,2);
  const result=JSON.parse(e.stdout);assert.ok(target==='browser-manifest'?!result.backends.chromium.available:result.error.code==='CONFIG_INVALID');return true;
 });
});
test('relocated runtime rejects non-regular and malformed build locks before creating a run',{skip:process.platform==='win32'},async t=>{
 const root=await temp(t),installation=join(root,'installation');await mkdir(installation);
 await cp('dist',join(installation,'dist'),{recursive:true});await cp('package.json',join(installation,'package.json'));
 await symlink(join(process.cwd(),'node_modules'),join(installation,'node_modules'));
 const lock=join(installation,'browsers.lock.json'),config=join(root,'source.json'),request=join(root,'request.json'),data=join(root,'state');
 await writeFile(config,JSON.stringify(source()));await writeFile(request,JSON.stringify({schema_version:'4',source_id:'fixture',seed_urls:['http://127.0.0.1:9/unused']}));
 const reject=()=>assert.rejects(()=>exec(process.execPath,[join(installation,cli),'collect','--source',config,'--request',request,'--data-dir',data],{encoding:'utf8',timeout:3500,killSignal:'SIGKILL'}),e=>{
  assert.equal(e.killed,false,'Build lock validation must not hang');assert.equal(e.code,2);assert.equal(JSON.parse(e.stdout).error.code,'CAPABILITY_UNAVAILABLE');return true;
 });
 await exec('mkfifo',[lock]);await reject();await rm(lock);
 await writeFile(lock,Buffer.from([0xff]));await reject();
 await writeFile(lock,Buffer.alloc(1048577,0x20));await reject();
 await assert.rejects(()=>readdir(data),{code:'ENOENT'});
});
test('private sessions reject malformed UTF-8 without rewriting the saved bytes or retaining the lock',async t=>{
 const root=await temp(t),config=validateConfig(source({session_ref:'encoding'})),store=new SessionStore();
 await store.open(root,config,'impit','fixture');store.state={text:'encoding-marker'};await store.save();await store.close();
 const path=join(root,'sessions','fixture','impit','encoding','state.json'),valid=await readFile(path);
 const [a,b]=valid.toString('utf8').split('encoding-marker'),bad=Buffer.concat([Buffer.from(a),Buffer.from([0xff]),Buffer.from(b)]);await writeFile(path,bad);
 const broken=new SessionStore();try{await assert.rejects(()=>broken.open(root,config,'impit','fixture'),{code:'STORAGE_ERROR'});}finally{await broken.close();}
 assert.deepEqual(await readFile(path),bad);await writeFile(path,valid);
 const good=new SessionStore();try{await good.open(root,config,'impit','fixture');assert.equal(good.state.text,'encoding-marker');}finally{await good.close();}
});
test('session state must be an object rather than an array that silently loses cookie properties',async t=>{
 const root=await temp(t),config=validateConfig(source({session_ref:'shape'})),store=new SessionStore();
 await store.open(root,config,'impit','fixture');await store.save();await store.close();
 const path=join(root,'sessions','fixture','impit','shape','state.json'),saved=JSON.parse(await readFile(path,'utf8'));saved.state=[];await writeFile(path,JSON.stringify(saved));const before=await readFile(path);
 const next=new SessionStore();try{await assert.rejects(()=>next.open(root,config,'impit','fixture'),{code:'STORAGE_ERROR'});}finally{await next.close();}
 assert.deepEqual(await readFile(path),before);
});
test('cleanup receipts reject malformed UTF-8 instead of reporting altered provenance as valid',async t=>{
 const root=await temp(t),id=randomUUID(),folder=join(root,'cleanup',id);await mkdir(folder,{recursive:true});
 const receipt={schema_version:'1',run_id:id,operation_id:randomUUID(),state:'completed',created_at:new Date().toISOString(),finished_at:new Date().toISOString(),source_id:'encoding-marker',snapshot_seq:1,bytes:0,files:0,items:[]};
 const [a,b]=JSON.stringify(receipt).split('encoding-marker'),bytes=Buffer.concat([Buffer.from(a),Buffer.from([0xff]),Buffer.from(b)]),path=join(folder,'receipt.json');await writeFile(path,bytes);
 const plan=await planCleanup({data_dir:root});assert.equal(plan.entries.find(e=>e.run_id===id).reason,'invalid_cleanup_record');assert.deepEqual(await readFile(path),bytes);
});
for(const stopSignal of ['SIGTERM','SIGINT'])test('CLI '+stopSignal+' ends blocked stdout while keeping committed records readable',{skip:process.platform==='win32'},async t=>{
 const root=await temp(t),payload='x'.repeat(1024*1024),server=http.createServer((_req,res)=>{res.setHeader('content-type','text/html');res.end('<h1>'+payload+'</h1>');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const base='http://127.0.0.1:'+server.address().port,s=join(root,'source.json'),r=join(root,'request.json');
 await writeFile(s,JSON.stringify(source({respect_robots_txt:false,limits:{min_interval_ms:0,http_timeout_ms:10000,run_timeout_ms:30000}})));await writeFile(r,JSON.stringify({schema_version:'4',source_id:'fixture',seed_urls:[base+'/one',base+'/two']}));
 const child=spawn(process.execPath,[cli,'collect','--source',s,'--request',r,'--data-dir',root],{stdio:['ignore','pipe','pipe']});
 let id,stderr='',timedOut=false;child.stderr.on('data',chunk=>{stderr+=chunk});
 const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
 // After handing off the record the writer can still hold an exclusive
 // SQLite lock for page_result. Its log entry follows COMMIT, even while
 // the CLI is blocked writing the preceding record to stdout.
 let prefix='';
 child.stdout.setEncoding('utf8');
 child.stdout.on('data',chunk=>{
  prefix+=chunk;
  if(!prefix.includes(payload.slice(0,1024)))return;
  child.stdout.pause();
  id=JSON.parse(prefix.split('\n',1)[0]).run_id;
 });
 const guard=setTimeout(()=>{timedOut=true;child.kill('SIGKILL')},10000);
 try{
  const until=Date.now()+7000;let ready=false;
  while(Date.now()<until){
   if(id){
    const log=await readFile(join(root,'runs',id,'events.jsonl'),'utf8');
    if(log.endsWith('\n')){
     const last=JSON.parse(log.trimEnd().split('\n').at(-1));
     if(last.type==='page_result'){
      assert.equal(last.run_id,id);
      assert.equal(last.data.page_status,'success');
      const state=await readRun(id,{data_dir:root});
      assert.equal(state.seq,last.seq);
      assert.ok(state.counts.records>=1&&state.seq>=4);
      ready=true;
      break;
     }
    }
   }
   await sleep(20);
  }
  assert.equal(ready,true,'The fixture must commit a large record before stopping output');
  assert.ok(!prefix.includes(payload),'The fixture must leave the large record partially unread');
  const deadline=setTimeout(()=>{timedOut=true;child.kill('SIGKILL')},2500);let result;
  try{child.kill(stopSignal);result=await exited;}finally{clearTimeout(deadline);}
  child.stdout.destroy();assert.equal(timedOut,false,'Stop signal must interrupt output backpressure');assert.equal(result.code,130,stderr);
  const state=await readRun(id,{data_dir:root});assert.ok(state.counts.records>=1);
  const report=await exportRun(id,{data_dir:root,format:'json'}),records=JSON.parse(await readFile(join(root,report.path),'utf8'));assert.equal(records.length,state.counts.records);assert.ok(records.every(x=>x.payload.title===payload&&x.content_hash===hash(x.payload)));
  if(state.resumable){let last;for await(const e of resume(id,{data_dir:root}))last=e;assert.equal(last.data.counts.records,2);assert.equal(last.data.status,'success');}
 }finally{clearTimeout(guard);child.kill('SIGKILL');child.stdout.destroy();await exited;}
});

async function receiptFixture(t){
 const root=await temp(t),id=randomUUID(),folder=join(root,'cleanup',id);await mkdir(folder,{recursive:true});
 const directory=path=>({area:'run',path,kind:'directory',dev:'1',ino:'1',size:0,mtime:'1'});
 const receipt={schema_version:'1',run_id:id,operation_id:randomUUID(),state:'staging',created_at:new Date().toISOString(),finished_at:null,source_id:'fixture',snapshot_seq:1,bytes:0,files:0,items:[directory('')]};
 await writeReceipt(root,receipt);return {root,id,folder,receipt,directory};
}
test('cleanup never replaces a readable receipt with an inventory larger than the reader accepts',async t=>{
 const {root,id,folder,receipt,directory}=await receiptFixture(t),path=join(folder,'receipt.json'),before=await readFile(path);
 const items=[directory(''),directory('crawlee')];let prefix='crawlee';
 for(let i=0;i<16;i++){prefix+='/'+String(i).padStart(2,'0')+'a'.repeat(218);items.push(directory(prefix));}
 for(let i=0;i<9500;i++)items.push({area:'run',path:prefix+'/file-'+i,kind:'file',dev:'1',ino:String(i+2),size:0,mtime:'1'});
 const oversized={...receipt,files:9500,items};assert.ok(Buffer.byteLength(JSON.stringify(oversized))>33554432);
 await assert.rejects(()=>writeReceipt(root,oversized));assert.deepEqual(await readFile(path),before);assert.equal((await readReceipt(root,id)).operation_id,receipt.operation_id);
});
test('failed cleanup receipt writes remove only their temporary file and preserve the old receipt',async t=>{
 const {root,id,folder,receipt}=await receiptFixture(t),before=await readFile(join(folder,'receipt.json')),original=fs.promises.open;
 fs.promises.open=async(...args)=>{const file=await original(...args);if(String(args[0]).startsWith(folder+'/receipt-')&&String(args[0]).endsWith('.tmp'))file.writeFile=async()=>{throw Object.assign(new Error('fixture write failure'),{code:'EIO'});};return file;};syncBuiltinESMExports();
 try{await assert.rejects(()=>writeReceipt(root,{...receipt,snapshot_seq:2}));}finally{fs.promises.open=original;syncBuiltinESMExports();}
 assert.deepEqual(await readdir(folder),['receipt.json']);assert.deepEqual(await readFile(join(folder,'receipt.json')),before);assert.equal((await readReceipt(root,id)).snapshot_seq,1);
});
