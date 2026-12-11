import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest,'Actual pinned browsers are required.');
for(const mode of ['browser','stealth'])for(const stage of ['download','dialog','storage-cancel','reported-storage-cancel','route-cleanup'])test(mode+' RF2 page ownership: '+stage,async t=>{
 const root=await mkdtemp(join(tmpdir(),'collector-rf2-page-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const script=`import {validateConfig} from './dist/index.js';
import {BrowserBackend} from './dist/backends/browser.js';
import {browserFiles} from './dist/backends/browser-files.js';
import {BrowserRequestGate} from './dist/backends/request-gate.js';
import {ImpitBackend} from './dist/backends/impit.js';
import {SessionStore} from './dist/storage/session-store.js';
import {CollectorError} from './dist/contracts/errors.js';
import {source} from './tests/fixture.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:http';
const [root,manifest,mode,stage]=process.argv.slice(1),stop=new AbortController();
const server=createServer((req,res)=>{
 if(req.url==='/file'){res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':'attachment; filename="test.txt"'});res.end('local fixture');}
 else{res.writeHead(200,{'content-type':'text/html'});res.end('<h1>Local fixture</h1><script>'+ (stage==='download'?'setTimeout(()=>location.href="/file",50)':stage==='dialog'?'alert("local")':'')+'</script>');}
});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const config=validateConfig(source({mode,respect_robots_txt:false,...(stage==='download'?{browser:{wait_selector:'#never'}}:{}),limits:{min_interval_ms:0,browser_timeout_ms:20000,run_timeout_ms:60000}}));
const policy=new ImpitBackend(config);await policy.start();
const backend=new BrowserBackend(config,await browserFiles(manifest,mode==='browser'?'chromium':'camoufox'),policy,root);
const bind=BrowserRequestGate.prototype.bind,save=SessionStore.prototype.save;let page,started=0,ended=0,code,cause=false,closes=0;
BrowserRequestGate.prototype.bind=async function(p,...args){
 await bind.call(this,p,...args);page=p;
 if(stage==='route-cleanup'){const unroute=backend.context.unrouteAll.bind(backend.context);backend.context.unrouteAll=async(...args)=>{await unroute(...args);throw new Error('Route cleanup failure');};}
 const close=p.close.bind(p);p.close=async()=>{closes++;await close();};
 const on=p.on;p.on=function(event,listener){
  if(event===stage)return on.call(this,event,value=>{
   const method=stage==='download'?'cancel':'dismiss',original=value[method].bind(value);
   value[method]=async()=>{started=Date.now();try{await original();}finally{await delay(150);ended=Date.now();}throw new Error('Auxiliary callback failure');};listener(value);
  });return on.call(this,event,listener);
 };
};
if(stage.endsWith('storage-cancel'))SessionStore.prototype.save=async function(){await save.call(this);const error=new CollectorError('STORAGE_ERROR','fixture','Browser session write failure.');if(stage==='reported-storage-cancel')backend.guardFailure(error);stop.abort();throw stage==='storage-cancel'?error:new Error('Browser operation interrupted.');};
try{
 try{await backend.fetch('http://127.0.0.1:'+server.address().port+'/',stop.signal);}catch(error){code=error.code;cause=!!error.cause;}
 console.log(JSON.stringify({code,cause,started,ended,at:Date.now(),pageClosed:page.isClosed(),closes,signalCleared:backend.requestSignal===undefined}));
}finally{BrowserRequestGate.prototype.bind=bind;SessionStore.prototype.save=save;await backend.close();await policy.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}`;
 const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,root,manifest,mode,stage],{encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
 const result=JSON.parse(stdout);assert.equal(result.code,stage==='download'?'POLICY_DENIED':['dialog','route-cleanup'].includes(stage)?'INTERNAL_ERROR':'STORAGE_ERROR');
 assert.equal(result.pageClosed,true);assert.equal(result.closes,1);assert.equal(result.signalCleared,true);
 if(stage==='route-cleanup')assert.equal(result.cause,true);
 if(['download','dialog'].includes(stage)){assert.equal(result.cause,true);assert.ok(result.started>0);assert.ok(result.ended-result.started>=140);assert.ok(result.at>=result.ended);}
});
