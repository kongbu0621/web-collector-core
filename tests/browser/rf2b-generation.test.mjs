import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;assert.ok(manifest,'Actual pinned browsers are required.');
for(const mode of ['browser','stealth'])for(const stage of ['restart-session','close-active','late-context'])test(mode+' RF2b generation ownership: '+stage,{timeout:60000},async()=>{
 const script=`import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';import {chromium,firefox} from 'playwright';
import {validateConfig} from './dist/index.js';import {BrowserBackend} from './dist/backends/browser.js';
import {browserFiles} from './dist/backends/browser-files.js';import {ImpitBackend} from './dist/backends/impit.js';import {fixture,source} from './tests/fixture.mjs';
const [manifest,mode,stage]=process.argv.slice(1),site=await fixture(),root=await mkdtemp(join(tmpdir(),'rf2b-real-'));
const config=validateConfig(source({mode,respect_robots_txt:false,limits:{min_interval_ms:0,browser_timeout_ms:30000,run_timeout_ms:60000}}));
const policy=new ImpitBackend(config);await policy.start();const backend=new BrowserBackend(config,await browserFiles(manifest,mode==='browser'?'chromium':'camoufox'),policy,root);
let createdResolve;const created=new Promise(r=>createdResolve=r);let acquiredContext,contextReleases=0;
const engine=mode==='browser'?chromium:firefox,launch=engine.launch;
if(stage==='late-context')engine.launch=async(...args)=>{const browser=await launch.apply(engine,args),newContext=browser.newContext.bind(browser);browser.newContext=async(...options)=>{const context=await newContext(...options);acquiredContext=context;const close=context.close.bind(context);context.close=async()=>{contextReleases++;return close();};const disconnected=new Promise(r=>browser.once('disconnected',r));createdResolve();await disconnected;return context;};return browser;};
try{
 if(stage==='restart-session'){
  await backend.fetch(site.base+'/set-session',new AbortController().signal);const generation=backend.generation,browser=generation.browser;
  await browser.close();const result=await backend.fetch(site.base+'/read-session',new AbortController().signal);
  assert.ok(result.text.includes('cookie:yes/storage:saved'));assert.notEqual(backend.generation,generation);assert.equal(browser.isConnected(),false);assert.equal(backend.session,generation.session);
  await backend.close();assert.equal(backend.generation.browser.isConnected(),false);
 }else{
  const work=backend.fetch(site.base+(stage==='late-context'?'/ok':'/slow'),new AbortController().signal);const outcome=work.catch(e=>e);
  if(stage==='late-context')await created;else{const until=Date.now()+20000;while(!site.hits.some(h=>h.url==='/slow')){assert.ok(Date.now()<until,'fixture navigation did not start');await delay(25);}}
  const close=backend.close();assert.equal(backend.close(),close);await close;assert.equal((await outcome).code,'CANCELLED');assert.equal(backend.generation.browser?.isConnected()??false,false);
  if(stage==='late-context'){assert.equal(contextReleases,1);assert.equal(acquiredContext.pages().length,0);}
 }
 console.log(JSON.stringify({status:'PASS',mode,stage,contextReleases}));
}finally{engine.launch=launch;await backend.close();await policy.close();await site.close();await rm(root,{recursive:true,force:true});}`;
 const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,manifest,mode,stage],{encoding:'utf8',timeout:55000,killSignal:'SIGKILL'});assert.equal(JSON.parse(stdout).status,'PASS');
});
