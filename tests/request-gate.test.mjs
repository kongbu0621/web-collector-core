import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {stat,readFile} from 'node:fs/promises';
import {BrowserRequestGate} from '../dist/backends/request-gate.js';
import {GuardProxy} from '../dist/backends/guard-proxy.js';
import {validateConfig} from '../dist/index.js';
import {source} from './fixture.mjs';

async function fixture(){
  const decisions=[],failures=[];
  const gate=new BrowserRequestGate('camoufox',async request=>{decisions.push(request)},error=>failures.push(error));
  const proxy=new GuardProxy(validateConfig(source()),undefined,gate);await proxy.start();
  const request=(url,body='',method='POST')=>new Promise((resolve,reject)=>{
    const target=new URL(proxy.url),req=http.request({hostname:target.hostname,port:target.port,path:url,method,headers:{'content-length':Buffer.byteLength(body)}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}));
    });req.on('error',reject);req.end(body);
  });
  const bind=async()=>{await request(gate.controlUrl+'/ready');await gate.bind({evaluate:async(_fn,url)=>request(url,'','GET')},AbortSignal.timeout(1000))};
  return {gate,proxy,request,bind,decisions,failures,close:async()=>{await gate.close();await proxy.close()}};
}
test('local guard capability only accepts exact endpoints; arbitrary proxy requests still need authentication',async()=>{
  const f=await fixture();try{
    for(const url of ['http://127.0.0.1/public',f.gate.controlUrl+'/check?extra=1',f.gate.controlUrl+'/check/','http://collector-guard.invalid/wrong/ready'])
      assert.equal((await f.request(url)).status,407);
    assert.equal((await f.request(f.gate.controlUrl+'/ready')).status,200);
    assert.equal(f.decisions.length,0);assert.equal(f.proxy.last_error,null);
  }finally{await f.close()}
});
test('local guard rejects malformed, oversized and unowned decisions before authorization',async()=>{
  const f=await fixture();const valid={url:'https://example.com/',method:'GET',type:'main_frame',redirect_count:0,body_bytes:0};
  try{
    assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(valid))).text).allow,false);assert.equal(f.decisions.length,0);
    await f.bind();
    for(const value of ['{',JSON.stringify({...valid,headers:{Authorization:'not-accepted'}}),JSON.stringify({...valid,redirect_count:-1}),'x'.repeat(17000)])
      assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',value)).text).allow,false);
    assert.equal(f.decisions.length,0);assert.equal(f.failures.length,4);
    assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(valid))).text).allow,true);
    assert.deepEqual(f.decisions,[{...valid,main_document:true}]);await f.gate.unbind();await f.gate.unbind();
    assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(valid))).text).allow,false);assert.equal(f.decisions.length,1);
  }finally{await f.close()}
});
test('missing Camoufox guard readiness fails closed when caller cancels',async()=>{
  const f=await fixture(),controller=new AbortController();const timer=setTimeout(()=>controller.abort(),25);let evaluated=false;
  try{await assert.rejects(()=>f.gate.bind({evaluate:async()=>{evaluated=true}},controller.signal));assert.equal(evaluated,false);assert.equal(f.decisions.length,0)}finally{clearTimeout(timer);await f.close()}
});
test('Camoufox guard is a private temporary local extension and is removed on close',async()=>{
  const f=await fixture();let path;
  try{await f.gate.prepare();path=f.gate.addonDirectory;assert.equal((await stat(path)).mode&0o777,0o700);
    assert.equal((await stat(path+'/background.js')).mode&0o777,0o600);const manifest=JSON.parse(await readFile(path+'/manifest.json','utf8'));
    assert.ok(manifest.permissions.includes('webRequestBlocking'));assert.equal(manifest.incognito,'spanning');
    assert.ok((await readFile(path+'/background.js','utf8')).includes(f.gate.controlUrl));
  }finally{await f.close()}
  await assert.rejects(()=>stat(path),{code:'ENOENT'});
});
