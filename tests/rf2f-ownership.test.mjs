import {test} from 'node:test';
import {getEventListeners} from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,rm,readFile,readdir,writeFile,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {collect,readRun,exportRun,executeCleanup,planCleanup} from '../dist/index.js';
import {fixture,source} from './fixture.mjs';
import {TimeBudget} from '../dist/core/time-budget.js';
const fault=()=>Object.assign(new Error('fixture-private-path'),{code:'EIO'});
function patch(t,obj,key,replace){
  const old=obj[key];obj[key]=replace(old);syncBuiltinESMExports();
  t.after(()=>{obj[key]=old;syncBuiltinESMExports();});
}
async function run(t){
  const data_dir=await mkdtemp(join(tmpdir(),'collector-publish-')), site=await fixture();
  t.after(async()=>{await site.close();await rm(data_dir,{recursive:true,force:true});});
  const options={data_dir,source:source({respect_robots_txt:false})};
  const request={schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']};
  let end;for await(const e of collect(request,options))end=e;
  assert.equal(end.data.status,'success');
  const id=end.run_id;
  return {data_dir,id,request,options,folder:join(data_dir,'exports',id),
    apply:signal=>executeCleanup({data_dir,retain_days:0,signal}),
    publish:signal=>exportRun(id,{data_dir,format:'json',signal})};
}
function storage(e){assert.equal(e.code,'STORAGE_ERROR');assert.ok(!e.message.includes('fixture-private'));return true;}
for(const stage of ['close','collision','first-sync','unlink','last-sync','rollback','replaced','cancel-after-link']){
  test('RF2f export publication '+stage,async t=>{
    const {publish,folder,id,data_dir}=await run(t);
    let linked=false,closes=0,pinCloses=0,unlinks=0,syncs=0,target;
    const stop=new AbortController();
    patch(t,fs.promises,'open',open=>async(...args)=>{
      const f=await open(...args),path=String(args[0]);
      if(path.endsWith('.tmp')&&path.startsWith(folder)){
        const close=f.close.bind(f);
        if (args[1] === 'wx+') f.close=async()=>{closes++;await close();if(stage==='close')throw fault();};
        else f.close=async()=>{pinCloses++;await close();};
      }
      if(path===folder){
        const sync=f.sync.bind(f);f.sync=async()=>{
          await sync();syncs++;
          if(stage==='replaced'){await rename(target,target+'.saved');await writeFile(target,'foreign');throw fault();}
          if((syncs===1&&['first-sync','rollback'].includes(stage))||(syncs===2&&stage==='last-sync'))throw fault();
        };
      }
      return f;
    });
    patch(t,fs.promises,'link',link=>async(a,b)=>{
      target=b;if(stage==='collision')await writeFile(b,'foreign');
      await link(a,b);linked=true;if(stage==='cancel-after-link')stop.abort();
    });
    patch(t,fs.promises,'unlink',remove=>async path=>{
      if(path===target&&stage==='rollback')throw fault();
      if(String(path).endsWith('.tmp')&&++unlinks===1&&stage==='unlink')throw fault();
      return remove(path);
    });
    if(stage==='cancel-after-link')assert.equal((await publish(stop.signal)).records,1);
    else await assert.rejects(publish(stop.signal),e=>{
      storage(e);if(stage==='rollback')assert.equal(e.cause.errors.length,2);return true;
    });
    assert.equal(linked,!['close','collision'].includes(stage));assert.equal(closes,1);assert.equal(pinCloses,1);
    assert.equal(unlinks,stage==='unlink'?2:1);
    const files=await readdir(folder);assert.ok(!files.some(n=>n.endsWith('.tmp')));
    if(['collision','replaced'].includes(stage))assert.equal(await readFile(target,'utf8'),'foreign');
    else if(['rollback','cancel-after-link'].includes(stage))assert.equal(JSON.parse(await readFile(target,'utf8')).length,1);
    else assert.deepEqual(files,[]);
    assert.equal((await readRun(id,{data_dir})).counts.records,1);
    // A fresh writer must be able to acquire the run after any publication outcome.
    const db=new DatabaseSync(join(data_dir,'runs',id,'writer.sqlite'));
    try{db.exec('PRAGMA busy_timeout=0;BEGIN EXCLUSIVE');}finally{db.close();}
  });
}
for(const stage of ['rename','abort','published-sync','foreign']){
  test('RF2f cleanup receipt '+stage,async t=>{
    const {apply,data_dir,id}=await run(t),dir=join(data_dir,'cleanup'),stop=new AbortController();
    let preparing,hit=false;
    patch(t,fs.promises,'rename',move=>async(a,b)=>{
      if(String(a).includes('/prepare-')&&String(b).endsWith('receipt.json')&&stage==='abort')stop.abort();
      if(stage!=='abort'&&String(a).includes('/prepare-')&&b===join(dir,id)&&!hit){
        hit=true;preparing=a;
        if(stage==='foreign')await writeFile(join(a,'unknown'),'foreign');
        if(stage!=='published-sync')throw fault();
      }
      return move(a,b);
    });
    patch(t,fs.promises,'open',open=>async(...args)=>{
      const f=await open(...args);
      if(args[0]===dir&&hit&&stage==='published-sync'){
        hit=false;f.sync=async()=>{throw fault();};
      }
      return f;
    });
    if(stage==='foreign'){
      await assert.rejects(apply(stop.signal),storage);
      assert.equal(await readFile(join(preparing,'unknown'),'utf8'),'foreign');
      assert.equal((await readRun(id,{data_dir})).status,'success');return;
    }
    const result=await apply(stop.signal);
    assert.equal(result.status,stage==='abort'?'cancelled':'partial');
    assert.deepEqual(await readdir(dir),stage==='published-sync'?[id]:[]);
    assert.equal((await readRun(id,{data_dir})).status,'success');
    if(stage==='published-sync')assert.equal(result.totals.pending,1);
    assert.equal((await apply()).totals.deleted_runs,1);
  });
}
test('RF2f directory failure plus close failure is reported before applying deletion',async t=>{
  const {data_dir,id,apply}=await run(t);let closes=0;
  patch(t,fs.promises,'opendir',open=>async path=>{
    const dir=await open(path),close=dir.close.bind(dir);
    dir.read=async()=>{throw fault();};dir.close=async()=>{closes++;await close();throw fault();};return dir;
  });
  await assert.rejects(apply(),e=>{storage(e);assert.equal(e.cause.errors.length,2);return true;});
  assert.equal(closes,1);assert.equal((await readRun(id,{data_dir})).status,'success');
});
test('RF2f failed preview lock release protects run',async t=>{
  const {data_dir,id}=await run(t);let calls=0;
  patch(t,DatabaseSync.prototype,'close',close=>function(){close.call(this);calls++;throw fault();});
  const report=await planCleanup({data_dir,retain_days:0});
  assert.equal(report.totals.candidates,0);assert.equal(calls,1);
  assert.equal(report.entries.find(e=>e.run_id===id).decision,'protected');
});
test('RF2f partial signal setup releases only the SDK listener',async t=>{
  const {request,options}=await run(t),signal=new AbortController().signal,pause_signal=new AbortController().signal;
  const host=()=>{};signal.addEventListener('abort',host);
  pause_signal.addEventListener=()=>{throw fault();};
  await assert.rejects(collect(request,{...options,signal,pause_signal}).next(),{code:'INTERNAL_ERROR'});
  assert.deepEqual(getEventListeners(signal,'abort'),[host]);
});
test('RF2f budget tick setup failure clears deadline before escaping',t=>{
  const original=setTimeout,clear=clearTimeout;let deadline,cleared;
  patch(t,globalThis,'setTimeout',()=> (...args)=>deadline=original(...args));
  patch(t,globalThis,'clearTimeout',()=>handle=>{cleared=handle;clear(handle);});
  patch(t,globalThis,'setInterval',()=>()=>{throw fault();});
  try{assert.throws(()=>new TimeBudget({elapsed:0,setElapsed(){}},5000));assert.ok(deadline);assert.equal(deadline,cleared);}
  finally{clearTimeout(deadline);}
});
for(const cmd of ['doctor','invalid'])test('RF2f CLI releases own listeners on '+cmd,async()=>{
  const script=[
    "const host=()=>{};process.on('SIGINT',host);process.on('SIGTERM',host);process.stdout.on('error',host);",
    "const counts=()=>[process.listenerCount('SIGINT'),process.listenerCount('SIGTERM'),process.stdout.listenerCount('error'),process.stdout.listenerCount('drain')];",
    "const before=counts();await import('./dist/cli/index.js');",
    "console.error(JSON.stringify({before,after:counts(),host:process.listeners('SIGINT').includes(host)&&process.listeners('SIGTERM').includes(host)&&process.stdout.listeners('error').includes(host)}));"
  ].join('\n');
  const p=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,'--',cmd],{timeout:10000}).catch(e=>e);
  assert.equal(p.code??0,cmd==='invalid'?2:0,p.stderr);
  const audit=JSON.parse(p.stderr.trim().split('\n').at(-1));assert.deepEqual(audit.before,audit.after);assert.ok(audit.host);
});
