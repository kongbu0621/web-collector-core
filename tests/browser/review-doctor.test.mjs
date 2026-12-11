import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chromium,firefox} from 'playwright';
import {capabilities} from '../../dist/index.js';
import {BrowserRequestGate} from '../../dist/backends/request-gate.js';
import {GuardProxy} from '../../dist/backends/guard-proxy.js';

const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest,'Doctor cleanup tests require real pinned browsers, never skip.');
for(const stage of ['unbind','gate-close'])test('doctor '+stage+' failure closes real browser and proxy resources and reports unavailability',async()=>{
 const launches=new Map([[chromium,chromium.launch],[firefox,firefox.launch]]),browsers=[],guards=[],gates=new Set();
 const start=GuardProxy.prototype.start,close=BrowserRequestGate.prototype.close,unbind=BrowserRequestGate.prototype.unbind;
 let result,failure,connected,listening,injected=false;
 for(const [engine,launch]of launches)engine.launch=async function(...args){const browser=await launch.apply(this,args);browsers.push(browser);return browser;};
 GuardProxy.prototype.start=async function(...args){guards.push(this);return start.apply(this,args);};
 if(stage==='unbind')BrowserRequestGate.prototype.unbind=async function(){
  gates.add(this);if(this.backend==='chromium'){injected=true;throw new Error('fixture-doctor-unbind');}return unbind.call(this);
 };
 else BrowserRequestGate.prototype.close=async function(){
  gates.add(this);await close.call(this);if(this.backend==='chromium'){injected=true;throw new Error('fixture-doctor-close');}
 };
 try{result=await capabilities({browser_manifest:manifest});}catch(error){failure=error;}
 finally{
  connected=browsers.filter(browser=>browser.isConnected()).length;
  listening=guards.filter(guard=>guard.server.listening).length;
  for(const [engine,launch]of launches)engine.launch=launch;
  GuardProxy.prototype.start=start;BrowserRequestGate.prototype.close=close;BrowserRequestGate.prototype.unbind=unbind;
  // Baseline failures must not leave real browser processes or listeners alive.
  await Promise.allSettled([...gates].map(gate=>gate.close()));
  await Promise.allSettled(browsers.map(browser=>browser.close()));
  await Promise.allSettled(guards.map(guard=>guard.close()));
 }
 assert.equal(injected,true);assert.equal(listening,0,'Doctor must close every started local proxy');
 assert.equal(connected,0,'Doctor must close every launched browser');
 assert.equal(failure,undefined,'Doctor must return a diagnostic instead of leaking the cleanup exception');
 assert.equal(result.backends.chromium.available,false);assert.equal(result.backends.camoufox.available,true);
 assert.ok(!JSON.stringify(result).includes('fixture-doctor-'));assert.equal(browsers.length,2);
});
