import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {setImmediate as tick} from 'node:timers/promises';
import {probeBrowser} from '../dist/core/doctor-probe.js';
import {BrowserRequestGate} from '../dist/backends/request-gate.js';
import {GuardProxy} from '../dist/backends/guard-proxy.js';
const files={backend:'chromium',build:'chromium-headless',version:'fixture',executable:'/fixture',directory:'/fixture'};
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
function fixture(t,stage){
 const calls=[],timers=[],cleared=[],set=globalThis.setTimeout,clear=globalThis.clearTimeout;let gate;
 t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{const timer=set(fn,ms,...args);timers.push(timer);return timer;});t.mock.method(globalThis,'clearTimeout',id=>{cleared.push(id);return clear(id);});
 const step=name=>{calls.push(name);if(stage===name)throw new Error('private-fixture');};
 const page={goto:async()=>{step('goto');await gate.authorize({url:'http://collector-doctor.invalid/guard-probe'});},close:async()=>step('page-close')};
 const context={newPage:async()=>{step('page');return page;},close:async()=>step('context-close')};
 const browser={version:()=>files.version,newContext:async()=>{step('context');return context;},close:async()=>step('browser-close')};
 t.mock.method(chromium,'launch',async()=>{step('launch');return browser;});
 for(const [name,fn] of Object.entries({prepare:async function(){gate=this;step('prepare');},attach:async()=>step('attach'),bind:async()=>step('bind'),idle:async()=>step('idle'),close:async()=>step('gate-close')}))t.mock.method(BrowserRequestGate.prototype,name,fn);
 t.mock.method(GuardProxy.prototype,'start',async function(){this.url='http://127.0.0.1:1';step('proxy');});t.mock.method(GuardProxy.prototype,'close',async()=>step('proxy-close'));
 return {calls,browser,page,context,timers,cleared,step};
}
for(const stage of ['prepare','proxy','launch','attach','context','page','bind','goto','idle'])test('doctor partial acquisition at '+stage+' closes every acquired resource',{timeout:5000},async t=>{
 const f=fixture(t,stage),result=await probeBrowser(files);assert.deepEqual(result,{verified:false,cleanup_failed:false});
 assert.ok(f.calls.includes('gate-close'));assert.ok(f.calls.includes('proxy-close'));
 assert.equal(f.calls.includes('browser-close'),['attach','context','page','bind','goto','idle'].includes(stage));
 assert.equal(f.calls.includes('context-close'),['page','bind','goto','idle'].includes(stage));assert.equal(f.calls.includes('page-close'),['bind','goto','idle'].includes(stage));
 assert.ok(f.timers.every(timer=>f.cleared.includes(timer)));
});
for(const stage of ['browser-close','page-close','context-close','gate-close','proxy-close'])test('doctor '+stage+' failure cannot skip independent cleanup',{timeout:5000},async t=>{
 const f=fixture(t,stage),result=await probeBrowser(files);assert.deepEqual(result,{verified:false,cleanup_failed:true});
 assert.deepEqual(f.calls.slice(-5),['browser-close','page-close','context-close','gate-close','proxy-close']);assert.ok(f.timers.every(timer=>f.cleared.includes(timer)));
});
test('doctor interrupts browser before a binding release that depends on it',{timeout:5000},async t=>{
 const f=fixture(t),interrupted=deferred();f.browser.close=async()=>{f.step('browser-close');interrupted.resolve();};
 t.mock.method(BrowserRequestGate.prototype,'close',async()=>{assert.ok(f.calls.includes('browser-close'));await interrupted.promise;f.step('gate-close');});
 assert.deepEqual(await probeBrowser(files),{verified:true,cleanup_failed:false});assert.ok(f.timers.every(timer=>f.cleared.includes(timer)));
});
test('doctor waits for delayed browser cleanup before reporting availability',{timeout:5000},async t=>{
 const f=fixture(t),entered=deferred(),release=deferred();let done=false;
 f.browser.close=async()=>{f.step('browser-close');entered.resolve();await release.promise;};
 const pending=probeBrowser(files).then(result=>{done=true;return result;});await entered.promise;await tick();assert.equal(done,false);assert.ok(!f.calls.includes('gate-close'));release.resolve();assert.deepEqual(await pending,{verified:true,cleanup_failed:false});
});
