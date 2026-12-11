import {test} from 'node:test';
import assert from 'node:assert/strict';
import {onceAsync,OperationGroup} from '../dist/core/lifecycle.js';
import {ResourceScope} from '../dist/core/resource-scope.js';
const deferred=()=>Promise.withResolvers();

test('RF2b shared async release publishes before reentry and preserves rejection',async()=>{
 let close,inside,calls=0;const error=new Error('release');
 close=onceAsync(async()=>{calls++;inside=close();throw error;});
 const first=close();assert.equal(inside,first);assert.equal(close(),first);
 await assert.rejects(first,e=>e===error);assert.equal(calls,1);assert.equal(close(),first);
});
test('RF2b operation admission stops before the queued factory can create resources',async()=>{
 const group=new OperationGroup();let calls=0;
 const work=group.run(async()=>{calls++;});group.stop();
 await assert.rejects(work,{code:'CANCELLED'});await group.drain();assert.equal(calls,0);
 await assert.rejects(group.run(async()=>{calls++;}),{code:'CANCELLED'});assert.equal(calls,0);
});
test('RF2b operation drain joins rejection without swallowing the caller result',async()=>{
 const group=new OperationGroup(),gate=deferred(),started=deferred();const failure=new Error('caller');
 const work=group.run(async()=>{started.resolve();await gate.promise;throw failure;});await started.promise;
 let drained=false;group.stop();const done=group.drain().then(()=>{drained=true;});
 await Promise.resolve();assert.equal(drained,false);gate.resolve();await done;
 await assert.rejects(work,e=>e===failure);assert.equal(group.size,0);
});
test('RF2b explicit transfer releases only the receiving owner',async()=>{
 const before=new ResourceScope(),after=new ResourceScope();let count=0;
 const handle=before.defer('resource',()=>{count++;});after.defer('resource',()=>{count++;});handle.disown();
 await handle.release();await before.close();assert.equal(count,0);await after.close();assert.equal(count,1);
});
for(const stage of ['releasing','closed'])test('RF2b transfer is rejected after '+stage,async()=>{
 const scope=new ResourceScope(),gate=deferred();let count=0;
 const handle=scope.defer('resource',async()=>{count++;await gate.promise;});const done=scope.close();
 if(stage==='closed'){gate.resolve();await done;}
 assert.throws(()=>handle.disown(),/closing/);gate.resolve();await done;assert.equal(count,1);
});
test('RF2b completed callbacks do not accumulate; pending tasks and failures still drain',async()=>{
 const scope=new ResourceScope(),gate=deferred();let finished=false;
 scope.task('pending',async()=>{await gate.promise;finished=true;});
 for(let i=0;i<1000;i++){scope.task('done',async()=>{});await Promise.resolve();}
 const error=new Error('callback');scope.task('failed',async()=>{throw error;});await Promise.resolve();
 assert.equal(scope.entries.length,2);
 const close=scope.close();await Promise.resolve();assert.equal(finished,false);gate.resolve();
 assert.deepEqual(await close,[{resource:'failed',error}]);assert.equal(finished,true);
});
