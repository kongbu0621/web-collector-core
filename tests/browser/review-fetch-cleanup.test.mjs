import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest,'Fetch cleanup tests require the actual pinned Chromium and Camoufox browsers.');
for(const mode of ['browser','stealth'])for(const stage of ['normal','abort','download'])test(mode+' fetch '+stage+' cleanup failure releases the page without an unhandled rejection',async t=>{
 const root=await mkdtemp(join(tmpdir(),'collector-fetch-cleanup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const script=`import {validateConfig} from './dist/index.js';
import {BrowserBackend} from './dist/backends/browser.js';
import {browserFiles} from './dist/backends/browser-files.js';
import {BrowserRequestGate} from './dist/backends/request-gate.js';
import {ImpitBackend} from './dist/backends/impit.js';
import {fixture,source} from './tests/fixture.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:http';
const [root,manifest,stage,mode]=process.argv.slice(1),site=await fixture(),controller=new AbortController();
let downloadServer,target=site.base+(stage==='abort'?'/slow':'/ok');
if(stage==='download'){
 downloadServer=createServer((request,response)=>{
  if(request.url==='/file'){response.writeHead(200,{'content-type':'application/octet-stream','content-disposition':'attachment; filename="fixture.txt"'});response.end('Local fixture');}
  else{response.writeHead(200,{'content-type':'text/html'});response.end('<h1>Download fixture</h1><script>setTimeout(()=>location.href="/file",80)</script>');}
 });
 await new Promise(resolve=>downloadServer.listen(0,'127.0.0.1',resolve));target='http://127.0.0.1:'+downloadServer.address().port+'/';
}
const config=validateConfig(source({mode,respect_robots_txt:false,...(stage==='download'?{browser:{wait_selector:'#never-finished'}}:{}),limits:{min_interval_ms:0,browser_timeout_ms:20000,run_timeout_ms:60000}}));
const policy=new ImpitBackend(config);await policy.start();
const backend=new BrowserBackend(config,await browserFiles(manifest,mode==='browser'?'chromium':'camoufox'),policy,root);
const bind=BrowserRequestGate.prototype.bind,unbind=BrowserRequestGate.prototype.unbind;
let page,bound=false,injected=false,failure,result,stopTimer;const unhandled=[];
const onUnhandled=()=>unhandled.push(true);process.on('unhandledRejection',onUnhandled);
BrowserRequestGate.prototype.bind=async function(p,...args){
 await bind.call(this,p,...args);page=p;bound=true;
 if(stage==='abort')stopTimer=setTimeout(()=>controller.abort(),20);
 if(stage==='download'){
  const on=p.on;p.on=function(name,listener){
   if(name==='download')return on.call(this,name,download=>{download.cancel=async()=>{injected=true;throw new Error('Fixture download cancellation failure');};listener(download);});
   return on.call(this,name,listener);
  };
 }
};
BrowserRequestGate.prototype.unbind=async function(){await unbind.call(this);if(stage!=='download'&&bound&&!injected){injected=true;throw new Error('Fixture page cleanup failure');}};
try{
 try{await backend.fetch(target,controller.signal);}catch(error){failure=error;}
 await delay(0);
 result={injected,error:!!failure,code:failure?.code,unhandled:unhandled.length,pageClosed:page?.isClosed(),browserConnected:backend.browser?.isConnected()??false,requestSignalCleared:backend.requestSignal===undefined};
}finally{
 clearTimeout(stopTimer);BrowserRequestGate.prototype.bind=bind;BrowserRequestGate.prototype.unbind=unbind;
 const closing=backend.close();result.closePromiseShared=closing===backend.close();
 try{await closing;}catch(error){result.closeCode=error.code;}
 await policy.close();await site.close();
 if(downloadServer){downloadServer.closeAllConnections();await new Promise(resolve=>downloadServer.close(resolve));}
 await delay(0);result.unhandledAfterClose=unhandled.length;result.closedBrowserConnected=backend.browser?.isConnected()??false;
 process.removeListener('unhandledRejection',onUnhandled);
}
console.log(JSON.stringify(result));`;
 const child=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,root,manifest,stage,mode],{encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
 const result=JSON.parse(child.stdout);
 assert.equal(result.injected,true);assert.equal(result.error,true);
 assert.equal(result.closePromiseShared,true,'Repeated close must share the same cleanup result');
 assert.equal(result.closeCode,stage==='abort'?'INTERNAL_ERROR':undefined,'An interruption cleanup failure remains observable on backend close');
 assert.equal(result.unhandledAfterClose,0);assert.equal(result.closedBrowserConnected,false);
 assert.equal(result.code,stage==='abort'?'CANCELLED':stage==='normal'?'INTERNAL_ERROR':'POLICY_DENIED');
 assert.equal(result.unhandled,0,'Abort cleanup must attach a rejection handler immediately');
 assert.equal(result.pageClosed,true,'Unbind failure must not skip closing the real page');
 assert.equal(result.requestSignalCleared,true,'Fetch cleanup must clear page ownership even after an earlier error');
 if(stage!=='normal')assert.equal(result.browserConnected,false,'Abort cleanup must still close the actual browser');
 if(stage==='download')assert.equal(result.code,'POLICY_DENIED','Download cancellation failure must not replace the access-policy result');
});
