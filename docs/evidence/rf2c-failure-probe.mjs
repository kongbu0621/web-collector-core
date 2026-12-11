// Run against a separately compiled RF2b or RF2c tree; no external targets.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import threads from 'node:worker_threads';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
const root=process.argv[2];assert.ok(root&&isAbsolute(root));
const load=path=>import(pathToFileURL(join(root,'dist',path)));
const [{ImpitBackend},{validateConfig},{CollectorError},{parsePlugin}]=await Promise.all([load('backends/impit.js'),load('index.js'),load('contracts/errors.js'),load('adapters/plugin.js')]);
const runtime=JSON.parse(await readFile(join(root,'package.json'))).version,after=runtime==='0.1.0-rf2c';assert.ok(after||runtime==='0.1.0-rf2b');
const source=validateConfig({schema_version:'4',source_id:'probe',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],respect_robots_txt:false,extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']},limits:{min_interval_ms:0,http_timeout_ms:2000}});
const error=code=>new CollectorError(code,'probe','Classified fixture.');
const results={runtime};
for(const kind of ['cookie','size-unlock','storage-abort']){
 let cancelled=0,unlocked=0;const controller=new AbortController();
 const reader={read:async()=>({done:false,value:Buffer.from('large')}),cancel:async()=>{cancelled++;},releaseLock:()=>{unlocked++;if(kind==='size-unlock')throw new Error('secret-release');}};
 const response={status:200,headers:new Headers({'content-type':'text/plain','set-cookie':'a=b'}),body:{getReader:()=>reader,cancel:async()=>{cancelled++;}}};
 const jar={getCookieString:async()=>'',setCookie:async()=>{if(kind==='storage-abort')controller.abort();if(kind!=='size-unlock')throw error('STORAGE_ERROR');}};
 const backend=new ImpitBackend(source,jar);backend.proxy.start=async()=>{};backend.proxy.close=async()=>{};await backend.start();backend.client={fetch:async()=>response};
 try{const failure=await backend.fetch('http://127.0.0.1/item',controller.signal,false,1).catch(e=>e);results[kind]={code:failure.code,cancelled,unlocked};}finally{await backend.close();}
}
const Original=threads.Worker;let worker,terminations=0;
threads.Worker=class extends EventEmitter{stdout=new PassThrough();stderr=new PassThrough();constructor(){super();worker=this;}terminate(){terminations++;return Promise.reject(new Error('secret-terminate'));}};syncBuiltinESMExports();
try{const controller=new AbortController();const pending=parsePlugin({url:'http://127.0.0.1/',status:200,media_type:'text/html',text:'fixture',retry_after:null},source,{},controller.signal);controller.abort();const failure=await pending.catch(e=>e);results['worker-abort-terminate']={code:failure.code,terminations};}finally{threads.Worker=Original;syncBuiltinESMExports();}
assert.deepEqual(results.cookie,{code:'STORAGE_ERROR',cancelled:after?1:0,unlocked:0});
assert.deepEqual(results['size-unlock'],{code:after?'CONTENT_TOO_LARGE':'NETWORK_ERROR',cancelled:1,unlocked:1});
assert.deepEqual(results['storage-abort'],{code:after?'STORAGE_ERROR':'CANCELLED',cancelled:after?1:0,unlocked:0});
assert.deepEqual(results['worker-abort-terminate'],{code:after?'CANCELLED':'PARSE_ERROR',terminations:1});
console.log(JSON.stringify({status:'PASS',...results},null,2));
