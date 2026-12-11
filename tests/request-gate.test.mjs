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
  let bindingId;
  const bind=async(options={})=>{await request(gate.controlUrl+'/ready');let probes=0;await gate.bind({evaluate:async(_fn,url)=>{bindingId=url.split('/').at(-1);probes++;if(options.observe!==false&&probes>(options.missed??0))await request(gate.controlUrl+'/bound',JSON.stringify({binding_id:bindingId,tab_id:options.tab??1}));return request(url,'','GET')}},options.signal??AbortSignal.timeout(1000));return probes;};
  return {gate,proxy,request,bind,get bindingId(){return bindingId},decisions,failures,close:async()=>{await gate.close();await proxy.close()}};
}
test('local guard capability only accepts exact endpoints; arbitrary proxy requests still need authentication',async()=>{
  const f=await fixture();try{
    for(const url of ['http://127.0.0.1/public',f.gate.controlUrl+'/check?extra=1',f.gate.controlUrl+'/check/',f.gate.controlUrl+'/bind',f.gate.controlUrl+'/bind/'+'0'.repeat(32),'http://collector-guard.invalid/wrong/ready'])
      assert.equal((await f.request(url)).status,407);
    assert.equal((await f.request(f.gate.controlUrl+'/ready')).status,200);
    assert.equal(f.decisions.length,0);assert.equal(f.proxy.last_error,null);
  }finally{await f.close()}
});
test('local guard rejects malformed, oversized and unowned decisions before authorization',async()=>{
  const f=await fixture();const valid={binding_id:'0'.repeat(32),url:'https://example.com/',method:'GET',type:'main_frame',redirect_count:0,body_bytes:0};
  try{
    assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(valid))).text).allow,false);assert.equal(f.decisions.length,0);
    await f.bind();valid.binding_id=f.bindingId;
    for(const value of ['{',JSON.stringify({...valid,headers:{Authorization:'not-accepted'}}),JSON.stringify({...valid,redirect_count:-1}),'x'.repeat(17000)])
      assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',value)).text).allow,false);
    assert.equal(f.decisions.length,0);assert.equal(f.failures.length,4);
    assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(valid))).text).allow,true);
    const {binding_id,...request}=valid;assert.deepEqual(f.decisions,[{...request,main_document:true}]);await f.gate.unbind();await f.gate.unbind();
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
test('HTTP success for an unobserved local bind probe never grants page ownership',async()=>{
 const f=await fixture(),controller=new AbortController();const timer=setTimeout(()=>controller.abort(),80);
 try{await assert.rejects(()=>f.bind({observe:false,signal:controller.signal}),{code:'CANCELLED'});assert.equal(f.decisions.length,0);const result=await f.request(f.gate.controlUrl+'/bound',JSON.stringify({binding_id:f.bindingId,tab_id:1}));assert.equal(JSON.parse(result.text).allow,false);}finally{clearTimeout(timer);await f.close()}
});
test('late extension observation is recovered by local bind probes before authorization',async()=>{
 const f=await fixture();try{
  assert.equal(await f.bind({missed:2}),3);assert.equal(f.decisions.length,0);
  const payload={binding_id:f.bindingId,url:'https://example.com/',method:'GET',type:'main_frame',redirect_count:0,body_bytes:0};
  assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(payload))).text).allow,true);assert.equal(f.decisions.length,1);
 }finally{await f.close()}
});
test('stale binding acknowledgements and decisions cannot authorize or fail a new page',async()=>{
 const f=await fixture();try{
  await f.bind();const old=f.bindingId;for(const suffix of ['?extra=1','/'])assert.equal((await f.request(f.gate.controlUrl+'/bind/'+old+suffix,'','GET')).status,407);await f.gate.unbind();await f.bind({tab:2});assert.notEqual(f.bindingId,old);assert.equal((await f.request(f.gate.controlUrl+'/bind/'+old,'','GET')).status,407);
  for(const value of [{binding_id:old,tab_id:1},{binding_id:f.bindingId,tab_id:3},{binding_id:f.bindingId,tab_id:-1},{binding_id:f.bindingId,tab_id:2,extra:true}])assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/bound',JSON.stringify(value))).text).allow,false);
  const payload={binding_id:old,url:'https://example.com/',method:'GET',type:'main_frame',redirect_count:0,body_bytes:0};assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(payload))).text).allow,false);
  assert.equal(f.failures.length,0);assert.equal(f.decisions.length,0);payload.binding_id=f.bindingId;
  assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/check',JSON.stringify(payload))).text).allow,true);assert.equal(f.decisions.length,1);
 }finally{await f.close()}
});
test('binding cancellation interrupts a stuck page-side probe without issuing target decisions',async()=>{
 const f=await fixture(),controller=new AbortController();const timer=setTimeout(()=>controller.abort(),30);
 try{await f.request(f.gate.controlUrl+'/ready');await assert.rejects(()=>f.gate.bind({evaluate:async()=>new Promise(()=>{})},controller.signal),{code:'CANCELLED'});assert.equal(f.decisions.length,0);}finally{clearTimeout(timer);await f.close()}
});
test('unacknowledged binding reaches its finite deadline without target authorization',async()=>{
 const f=await fixture();const start=Date.now();
 try{await assert.rejects(()=>f.bind({observe:false,signal:new AbortController().signal}),{code:'CAPABILITY_UNAVAILABLE',stage:'browser_guard'});assert.ok(Date.now()-start>=9500);assert.equal(f.decisions.length,0);assert.equal(JSON.parse((await f.request(f.gate.controlUrl+'/bound',JSON.stringify({binding_id:f.bindingId,tab_id:1}))).text).allow,false);}finally{await f.close()}
});
