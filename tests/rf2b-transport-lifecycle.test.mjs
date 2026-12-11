import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import dns from 'node:dns/promises';
import {syncBuiltinESMExports} from 'node:module';
import {GuardProxy} from '../dist/backends/guard-proxy.js';
import {validateConfig} from '../dist/index.js';
import {source} from './fixture.mjs';
const deferred=()=>Promise.withResolvers();
const config=()=>validateConfig(source({allowed_hosts:['127.0.0.1','fixture.invalid'],limits:{http_timeout_ms:2000}}));
test('RF2b already closed late sockets are not retained or admitted after shutdown',async()=>{
 const proxy=new GuardProxy(config()),socket=new net.Socket();const closed=once(socket,'close');socket.destroy();await closed;
 proxy.track(socket);assert.equal(proxy.sockets.size,0);await proxy.close();proxy.track(socket);assert.equal(proxy.sockets.size,0);
});
function request(proxy,target,method='GET'){
 const url=new URL(proxy.url);const req=http.request({hostname:url.hostname,port:url.port,method,path:target,headers:{'proxy-authorization':'Basic '+Buffer.from(url.username+':'+url.password).toString('base64')}});
 req.on('error',()=>{});req.on('response',res=>{res.on('error',()=>{});res.resume();});req.on('connect',(_res,socket)=>{socket.on('error',()=>{});socket.destroy();});req.end();return req;
}
async function server(t,handler){const server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});return server;}
test('RF2b proxy rejects startup queued before immediate close without listening',async()=>{
 const proxy=new GuardProxy(config());const start=proxy.start();const outcome=start.catch(e=>e);const close=proxy.close();assert.equal(proxy.close(),close);await close;
 assert.equal((await outcome).code,'CANCELLED');assert.equal(proxy.server.listening,false);await assert.rejects(proxy.start(),{code:'CANCELLED'});
});
test('RF2b proxy closes a server that finishes listening after shutdown starts',{timeout:5000},async()=>{
 const proxy=new GuardProxy(config()),entered=deferred(),release=deferred();const listen=proxy.server.listen.bind(proxy.server);
 proxy.server.listen=(...args)=>{entered.resolve();void release.promise.then(()=>listen(...args));return proxy.server;};
 const start=proxy.start();assert.equal(proxy.start(),start);const outcome=start.catch(e=>e);await entered.promise;
 let done=false;const close=proxy.close();void close.then(()=>{done=true;});await Promise.resolve();assert.equal(done,false);release.resolve();await close;
 assert.equal((await outcome).code,'CANCELLED');assert.equal(proxy.server.listening,false);assert.equal(proxy.server.eventNames().length,0);
});
test('RF2b proxy joins pending authorization and never forwards after close',{timeout:5000},async t=>{
 let forwarded=0;const target=await server(t,(_req,res)=>{forwarded++;res.end('fixture');});
 const entered=deferred(),release=deferred();const proxy=new GuardProxy(config(),async()=>{entered.resolve();await release.promise;});await proxy.start();t.after(()=>proxy.close());
 request(proxy,'http://127.0.0.1:'+target.address().port+'/');await entered.promise;
 let done=false;const close=proxy.close();void close.then(()=>{done=true;});await new Promise(r=>setImmediate(r));assert.equal(done,false);
 release.resolve();await close;assert.equal(forwarded,0);assert.equal(proxy.sockets.size,0);assert.equal(proxy.server.listening,false);
});
for(const method of ['GET','CONNECT'])test('RF2b proxy drains pending DNS without opening a late '+method+' connection',{timeout:5000},async t=>{
 let forwarded=0;const target=await server(t,(_req,res)=>{forwarded++;res.end('fixture');});target.on('connection',()=>{forwarded++;});
 const entered=deferred(),release=deferred(),lookup=dns.lookup;dns.lookup=async(...args)=>{if(args[0]!=='fixture.invalid')return lookup(...args);entered.resolve();await release.promise;return [{address:'127.0.0.1',family:4}];};syncBuiltinESMExports();t.after(()=>{dns.lookup=lookup;syncBuiltinESMExports();});
 const proxy=new GuardProxy(config());await proxy.start();t.after(()=>proxy.close());
 request(proxy,method==='GET'?'http://fixture.invalid:'+target.address().port+'/':'fixture.invalid:'+target.address().port,method);await entered.promise;
 let done=false;const close=proxy.close();void close.then(()=>{done=true;});await new Promise(r=>setImmediate(r));assert.equal(done,false);release.resolve();await close;
 assert.equal(forwarded,0);assert.equal(proxy.sockets.size,0);assert.equal(proxy.server.listening,false);
});
test('RF2b proxy interrupts and joins active response sockets',{timeout:5000},async t=>{
 const entered=deferred(),disconnected=deferred();const target=await server(t,(_req,res)=>{res.write('partial');res.on('close',()=>disconnected.resolve());entered.resolve();});
 const proxy=new GuardProxy(config());await proxy.start();t.after(()=>proxy.close());request(proxy,'http://127.0.0.1:'+target.address().port+'/');await entered.promise;
 await proxy.close();await disconnected.promise;assert.equal(proxy.sockets.size,0);assert.equal(proxy.server.listening,false);
});
test('RF2b proxy server-close error is shared after callbacks and sockets drain',{timeout:5000},async()=>{
 const proxy=new GuardProxy(config());await proxy.start();const closeServer=proxy.server.close.bind(proxy.server);let calls=0;
 proxy.server.close=callback=>{calls++;return closeServer(()=>callback(new Error('server close report')));};
 const close=proxy.close();await assert.rejects(close,{code:'INTERNAL_ERROR'});assert.equal(proxy.close(),close);assert.equal(calls,1);assert.equal(proxy.server.eventNames().length,0);assert.equal(proxy.server.listening,false);
});
