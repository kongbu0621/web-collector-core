import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {ResourceScope} from '../dist/core/resource-scope.js';
import {decideCleanup} from '../dist/core/cleanup-decision.js';
import {CollectorError} from '../dist/contracts/errors.js';
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};

test('scope closes synchronously releasable resources before yielding and shares one promise',async()=>{
 const owner=new ResourceScope(),calls=[];
 queueMicrotask(()=>calls.push('writer'));
 owner.defer('sqlite',()=>{calls.push('sqlite');});
 owner.defer('lock',()=>{calls.push('lock');});
 const first=owner.close();assert.equal(first,owner.close());
 assert.deepEqual(calls,['sqlite','lock']);assert.deepEqual(await first,[]);
 assert.deepEqual(calls,['sqlite','lock','writer']);assert.equal(owner.close(),first);
});
test('explicit phases unblock a task before its join, regardless of registration order',async()=>{
 const owner=new ResourceScope(),wait=deferred(),calls=[];
 owner.task('producer',async()=>{await wait.promise;calls.push('joined');},20);
 owner.defer('channel',()=>{calls.push('unblocked');wait.resolve();},0);
 owner.defer('database',()=>{calls.push('database');},30);
 assert.deepEqual(await owner.close(),[]);assert.deepEqual(calls,['unblocked','joined','database']);
});
test('early release, concurrent close, and failures invoke each action exactly once',async()=>{
 const owner=new ResourceScope(),wait=deferred(),calls=[];
 const handle=owner.defer('first',async()=>{calls.push('first');await wait.promise;throw new Error('first');});
 owner.defer('second',()=>{calls.push('second');throw new Error('second');});
 const early=handle.release(),closed=owner.close();assert.equal(closed,owner.close());
 wait.resolve();await early;await handle.release();
 assert.deepEqual((await closed).map(f=>f.resource),['first','second']);assert.deepEqual(calls,['first','second']);
});
test('closing waits for a late acquisition and its asynchronous release',async()=>{
 const owner=new ResourceScope(),acquired=deferred(),released=deferred();let calls=0,finished=false;
 const result=owner.acquire('late',()=>acquired.promise,async value=>{assert.equal(value,42);calls++;await released.promise;});
 const rejected=assert.rejects(result,/owner began closing/),close=owner.close().then(()=>{finished=true;});
 acquired.resolve(42);await delay(0);assert.equal(calls,1);assert.equal(finished,false);
 released.resolve();await Promise.all([rejected,close]);assert.equal(calls,1);
});
test('acquisition factory can reentrantly initiate close without losing the later resource',async()=>{
 const owner=new ResourceScope(),wait=deferred();let closing,releases=0;
 const result=owner.acquire('reentrant',()=>{closing=owner.close();return wait.promise;},()=>{releases++;});
 wait.resolve({});await assert.rejects(result,/owner began closing/);await closing;assert.equal(releases,1);
});
for(const mode of ['reject','throw'])test('failed acquisition owns no resource: '+mode,async()=>{
 const owner=new ResourceScope();let released=0;
 const error=new Error(mode);
 const result=owner.acquire('missing',()=>{if(mode==='throw')throw error;return Promise.reject(error);},()=>{released++;});
 await assert.rejects(result,error);assert.deepEqual(await owner.close(),[]);assert.equal(released,0);
});
test('partial initialization releases the already owned resource after the later acquisition fails',async()=>{
 const owner=new ResourceScope();let released=0;
 owner.own('first',{},()=>{released++;});
 await assert.rejects(owner.acquire('second',async()=>{throw new Error('unavailable');},()=>assert.fail('not acquired')));
 await owner.close();assert.equal(released,1);
});
test('late release failure remains in the close report',async()=>{
 const owner=new ResourceScope(),wait=deferred(),failure=new Error('release');
 const result=owner.acquire('late',()=>wait.promise,async()=>{throw failure;});
 const close=owner.close();wait.resolve({});await assert.rejects(result);
 assert.deepEqual(await close,[{resource:'late',error:failure}]);
});
test('background rejection is observed immediately and reported at close',async()=>{
 const owner=new ResourceScope(),failure=new Error('private detail');
 owner.task('download',async()=>{throw failure;});await delay(0);
 assert.deepEqual(await owner.close(),[{resource:'download',error:failure}]);
});
test('callback work arriving during producer close is drained before close resolves',async()=>{
 const owner=new ResourceScope(),wait=deferred(),failure=new Error('callback');let complete=false;
 owner.defer('producer',async()=>{await delay(0);owner.task('late-callback',async()=>{await wait.promise;throw failure;});});
 const close=owner.close().then(report=>{complete=true;return report;});
 await delay(10);assert.equal(complete,false);wait.resolve();
 assert.deepEqual(await close,[{resource:'late-callback',error:failure}]);
});
test('closed owner refuses new acquisition and callbacks before invoking their factory',async()=>{
 const owner=new ResourceScope();await owner.close();let calls=0;
 assert.throws(()=>owner.acquire('late',async()=>{calls++;},()=>{}));
 assert.throws(()=>owner.task('late',async()=>{calls++;}));assert.equal(calls,0);
});
test('nested scopes retain all failures and close the child only once',async()=>{
 const parent=new ResourceScope(),child=parent.child('backend',new ResourceScope());let closes=0;
 child.defer('browser',()=>{closes++;throw new Error('browser');});
 child.defer('session',()=>{throw new Error('session');});
 await child.close();const failures=await parent.close();
 assert.deepEqual(failures.map(f=>f.resource),['backend/browser','backend/session']);assert.equal(closes,1);
});
for(const primaryCode of [undefined,'STORAGE_ERROR','PAUSED','CANCELLED','INTERNAL_ERROR'])for(const cleanupCode of ['INTERNAL_ERROR','STORAGE_ERROR'])
 test('cleanup selection primary '+primaryCode+' plus '+cleanupCode,()=>{
  const primary=primaryCode?new CollectorError(primaryCode,'fixture','primary'):undefined;
  const cleanup=new CollectorError(cleanupCode,'fixture','cleanup');
  const selected=decideCleanup(primary,[{resource:'backend',error:cleanup}]);
  assert.equal(selected.code,primaryCode==='STORAGE_ERROR'||cleanupCode==='STORAGE_ERROR'?'STORAGE_ERROR':primaryCode??cleanupCode);
  assert.deepEqual(selected.cause.errors,primary?[primary,cleanup]:[cleanup]);
  assert.equal(Object.keys(selected).includes('cause'),false);
 });
test('cleanup error ordering is stable and raw dependency details never enter public error JSON',()=>{
 const first=new Error('secret-path-and-token'),second=new Error('second');
 const result=decideCleanup(undefined,[{resource:'one',error:first},{resource:'two',error:second}]);
 assert.equal(result.code,'INTERNAL_ERROR');assert.deepEqual(result.cause.errors.map(error=>error.code),['INTERNAL_ERROR','INTERNAL_ERROR']);
 assert.equal(result.cause.errors.some(error=>error.message.includes('secret')),false);
 assert.equal(JSON.stringify(result.toJSON()).includes('secret'),false);assert.equal(decideCleanup(undefined,[]),undefined);
});
test('callback factory reentrant close waits for the task result and its failure',async()=>{
 const owner=new ResourceScope(),wait=deferred();let closing,finished=false;
 owner.task('callback',()=>{closing=owner.close().then(report=>{finished=true;return report;});return wait.promise;});
 await delay(0);assert.equal(finished,false);wait.reject(new Error('Late callback failure'));
 assert.deepEqual((await closing).map(failure=>failure.resource),['callback']);
});
test('early release reentrant close joins the in-progress release before reporting',async()=>{
 const owner=new ResourceScope(),wait=deferred();let closing,finished=false;
 const handle=owner.defer('resource',()=>{closing=owner.close().then(report=>{finished=true;return report;});return wait.promise;});
 const release=handle.release();await delay(0);assert.equal(finished,false);
 wait.reject(new Error('Late release failure'));await release;
 assert.deepEqual((await closing).map(failure=>failure.resource),['resource']);
});
test('late acquisition respects earlier interrupt phases before releasing',async()=>{
 const owner=new ResourceScope(),interrupt=deferred(),arrival=deferred(),calls=[];
 owner.defer('interrupt',async()=>{await interrupt.promise;calls.push('interrupted');},0);
 const acquired=owner.acquire('late',()=>arrival.promise,()=>{calls.push('released');},10);
 const close=owner.close(),rejected=assert.rejects(acquired,/owner began closing/);
 arrival.resolve({});await delay(0);assert.deepEqual(calls,[]);
 interrupt.resolve();await Promise.all([close,rejected]);assert.deepEqual(calls,['interrupted','released']);
});
test('late acquisition can be awaited by an owned task without a parent-close cycle',async()=>{
 const owner=new ResourceScope(),arrival=deferred();let rejected=false;
 owner.task('consumer',async()=>{try{await owner.acquire('late',()=>arrival.promise,()=>{},10);}catch{rejected=true;}},100);
 const close=owner.close();arrival.resolve({});assert.deepEqual(await close,[]);assert.equal(rejected,true);
});
