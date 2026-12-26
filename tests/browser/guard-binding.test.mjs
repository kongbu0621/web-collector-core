import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {collect,validateConfig} from '../../dist/index.js';
import {BrowserRequestGate} from '../../dist/backends/request-gate.js';
import {SessionStore} from '../../dist/storage/session-store.js';
import {trustedFixture} from '../tls/trusted-fixture.mjs';
const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest,'Binding tests require the actual pinned Camoufox browser');
let site;before(async()=>{site=await trustedFixture()});after(async()=>site?.close());
async function source(id){
 const config=validateConfig({schema_version:'4',source_id:id,allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],mode:'stealth',session_ref:'binding-test',respect_robots_txt:false,extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']},limits:{min_interval_ms:0,max_browser_requests:1,http_timeout_ms:5000,browser_timeout_ms:20000,run_timeout_ms:60000}});
 const store=new SessionStore();await store.open(site.root,config,'camoufox','152.0.4-beta.30');try{store.state.config={certificates:[site.ca]};await store.save();}finally{await store.close()}return config;
}
// Simulate the observed startup race: the local HTTP probe resolves, but the
// extension listener has not seen it. Only later probes reach the real browser.
test('Camoufox waits for observed ownership after two missed local bind probes',async()=>{
 const config=await source('late-binding'),original=BrowserRequestGate.prototype.bind;let missed=0,probes=0;const start=site.hits.length;
 BrowserRequestGate.prototype.bind=async function(page,...args){const evaluate=page.evaluate,gate=this;page.evaluate=async function(fn,arg,...rest){if(typeof arg==='string'&&arg.startsWith(gate.controlUrl+'/bind')){probes++;if(missed<2){missed++;return;}}return evaluate.call(this,fn,arg,...rest)};try{return await original.call(this,page,...args)}finally{page.evaluate=evaluate}};
 const events=[];try{for await(const e of collect({schema_version:'4',source_id:config.source_id,seed_urls:[site.base+'/ok']},{source:config,data_dir:site.root,browser_manifest:manifest}))events.push(e);}finally{BrowserRequestGate.prototype.bind=original}
 assert.equal(events.at(-1).data.status,'success',JSON.stringify(events.filter(e=>e.type==='page_result')));assert.equal(missed,2);assert.equal(probes,3);
 assert.equal(events.at(-1).data.counts.network_requests,1);assert.equal(site.hits.slice(start).filter(h=>h.url==='/ok').length,1);assert.equal(events.filter(e=>e.type==='record_committed').length,1);
 assert.ok(!JSON.stringify(events).includes('collector-guard.invalid'));
});
test('Camoufox cancellation while binding is unacknowledged sends no target request',async()=>{
 const config=await source('cancel-binding'),original=BrowserRequestGate.prototype.bind,controller=new AbortController();let probes=0,timer;const start=site.hits.length;
 BrowserRequestGate.prototype.bind=async function(page,...args){const evaluate=page.evaluate,gate=this;page.evaluate=async function(fn,arg,...rest){if(typeof arg==='string'&&arg.startsWith(gate.controlUrl+'/bind')){probes++;timer??=setTimeout(()=>controller.abort(),80);return;}return evaluate.call(this,fn,arg,...rest)};try{return await original.call(this,page,...args)}finally{page.evaluate=evaluate}};
 const events=[];try{for await(const e of collect({schema_version:'4',source_id:config.source_id,seed_urls:[site.base+'/ok']},{source:config,data_dir:site.root,browser_manifest:manifest,signal:controller.signal}))events.push(e);}finally{clearTimeout(timer);BrowserRequestGate.prototype.bind=original}
 assert.equal(events.at(-1).data.status,'cancelled');assert.ok(probes>=1);assert.equal(events.at(-1).data.counts.network_requests,0);assert.equal(site.hits.length,start);assert.equal(events.filter(e=>e.type==='record_committed').length,0);
});
