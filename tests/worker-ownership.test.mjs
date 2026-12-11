import {test} from 'node:test';
import assert from 'node:assert/strict';
import threads from 'node:worker_threads';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter,getEventListeners} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parsePlugin} from '../dist/adapters/plugin.js';
import {validateConfig,loadAdapterRegistry} from '../dist/index.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {pluginSource,adapterManifest,moduleCode,validResult} from './plugin-fixture.mjs';
const page={url:'http://127.0.0.1/',status:200,media_type:'text/html',text:'<h1>Fixture</h1>',retry_after:null};
const good={ok:true,text:JSON.stringify({api_version:'1',validation:'valid',records:[{id:'one',payload:{title:'OK'}}],links:[]})};
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const reason=code=>new CollectorError(code,'fixture','Classified stop.');
function install(t,{terminate=async()=>0,construct,listenFailure}={}){
  const Original=threads.Worker;let worker,calls=0,settings;
  class FakeWorker extends EventEmitter{
    stdout=new PassThrough();stderr=new PassThrough();
    constructor(_url,options){super();worker=this;settings=options;construct?.();}
    on(event,listener){super.on(event,listener);if(event===listenFailure)throw new Error('secret-setup');return this;}
    terminate(){calls++;return terminate();}
  }
  threads.Worker=FakeWorker;syncBuiltinESMExports();t.after(()=>{threads.Worker=Original;syncBuiltinESMExports();});
  return {get worker(){return worker;},get calls(){return calls;},get settings(){return settings;}};
}
const run=(signal,limits={})=>parsePlugin(page,validateConfig(pluginSource({limits:{adapter_timeout_ms:500,...limits}})),{},signal);
const clean=(fake,signal)=>{assert.equal(fake.calls,1);assert.deepEqual(fake.worker.eventNames(),[]);assert.equal(fake.worker.stdout.listenerCount('data'),0);assert.equal(fake.worker.stderr.listenerCount('data'),0);assert.equal(getEventListeners(signal,'abort').length,0);};

test('Worker result waits for termination; first outcome wins and listeners persist until termination',async t=>{
  const termination=deferred(),fake=install(t,{terminate:()=>termination.promise}),controller=new AbortController();let done=false;
  const pending=run(controller.signal).then(value=>{done=true;return value;});fake.worker.emit('message',good);await tick();
  assert.equal(fake.calls,1);assert.equal(done,false);assert.equal(fake.worker.listenerCount('error'),1);assert.equal(getEventListeners(controller.signal,'abort').length,0);
  fake.worker.emit('error',new Error('late-secret'));fake.worker.emit('message',{ok:false,code:'CONTENT_INVALID'});controller.abort();termination.resolve(0);
  assert.equal((await pending).records.length,1);clean(fake,controller.signal);assert.deepEqual(fake.settings.env,{});assert.deepEqual(fake.settings.execArgv,[]);
});
for(const code of ['CANCELLED','PAUSED','TIMEOUT','CONTENT_INVALID','BUDGET_EXCEEDED','STORAGE_ERROR'])test(`Worker ${code} is preserved when termination rejects`,async t=>{
  const fake=install(t,{terminate:async()=>{throw new Error('secret-terminate');}}),controller=new AbortController();
  const pending=run(controller.signal,code==='TIMEOUT'?{adapter_timeout_ms:10}:{});
  const rejected=assert.rejects(pending,e=>{assert.equal(e.code,code);assert.ok(e.cause instanceof AggregateError);assert.ok(e.cause.errors.every(e=>!e.message.includes('secret')));return true;});
  if(['CONTENT_INVALID','BUDGET_EXCEEDED'].includes(code))fake.worker.emit('message',{ok:false,code});else if(code!=='TIMEOUT')controller.abort(reason(code));
  await rejected;clean(fake,controller.signal);
});
test('Worker successful output followed by termination failure is not reported as success',async t=>{
  const fake=install(t,{terminate:async()=>{throw new Error('secret');}}),signal=new AbortController().signal,pending=run(signal);fake.worker.emit('message',good);
  await assert.rejects(pending,{code:'PARSE_ERROR'});clean(fake,signal);
});
test('Worker failure, exit, invalid output and combined stdout limit terminate exactly once',async t=>{
  const fake=install(t),signal=new AbortController().signal;
  for(const kind of ['error','exit','invalid','noise']){
    const previous=fake.calls,pending=run(signal),w=fake.worker;
    if(kind==='invalid')w.emit('message',{ok:true,text:'not-json'});
    else if(kind==='noise'){w.stdout.write(Buffer.alloc(32768));w.stderr.write(Buffer.alloc(32769));}
    else w.emit(kind,kind==='exit'?0:new Error('secret'));
    await assert.rejects(pending,{code:'PARSE_ERROR'});assert.equal(fake.calls,previous+1);assert.deepEqual(w.eventNames(),[]);assert.equal(getEventListeners(signal,'abort').length,0);
  }
});
test('Worker partial listener setup failure terminates worker and removes registered listeners',async t=>{
  const fake=install(t,{listenFailure:'message'}),signal=new AbortController().signal;
  await assert.rejects(run(signal),{code:'INTERNAL_ERROR'});clean(fake,signal);
});
test('Worker constructor failure is sanitized without attempting nonexistent worker cleanup',async t=>{
  const fake=install(t,{construct:()=>{throw new Error('secret-constructor');}}),signal=new AbortController().signal;
  await assert.rejects(run(signal),e=>e.code==='INTERNAL_ERROR'&&!e.message.includes('secret'));assert.equal(fake.calls,0);assert.equal(getEventListeners(signal,'abort').length,0);
});
test('Worker pre-abort prevents allocation; constructor-time abort is observed after listener installation',async t=>{
  const controller=new AbortController(),fake=install(t,{construct:()=>controller.abort()});
  await assert.rejects(run(controller.signal),{code:'CANCELLED'});clean(fake,controller.signal);
  await assert.rejects(run(controller.signal),{code:'CANCELLED'});assert.equal(fake.calls,1);
});
test('Worker real native termination completes before reporting cancellation even if wrapper subsequently fails',async t=>{
  const root=await mkdtemp(join(tmpdir(),'collector-rf2c-worker-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const manifest=await adapterManifest(root,{code:moduleCode('while(true){};return '+validResult)}),registry=await loadAdapterRegistry(manifest),original=threads.Worker.prototype.terminate,terminated=deferred();let id;
  threads.Worker.prototype.terminate=async function(){const result=await original.call(this);id=this.threadId;terminated.resolve();throw new Error('secret-after-real-termination');};
  t.after(()=>{threads.Worker.prototype.terminate=original;});
  const controller=new AbortController(),pending=parsePlugin(page,validateConfig(pluginSource()),registry.resolve('mixed-pages','1.0.0'),controller.signal);
  controller.abort();await assert.rejects(pending,{code:'CANCELLED'});await terminated.promise;assert.equal(id,-1);assert.equal(getEventListeners(controller.signal,'abort').length,0);
});

test('Worker listener cleanup failure cannot prevent other listener and timer removal',async t=>{
  const fake=install(t),signal=new AbortController().signal,pending=run(signal),remove=fake.worker.stdout.removeListener;
  fake.worker.stdout.removeListener=function(event,listener){remove.call(this,event,listener);throw new Error('secret-remove');};
  fake.worker.emit('message',good);await assert.rejects(pending,{code:'INTERNAL_ERROR'});clean(fake,signal);
});
