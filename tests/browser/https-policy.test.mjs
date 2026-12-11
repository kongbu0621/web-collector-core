import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {collect,resume,validateConfig,eventSchema} from '../../dist/index.js';
import {SessionStore} from '../../dist/storage/session-store.js';
import {RunStore} from '../../dist/storage/run-store.js';
import {trustedFixture} from '../tls/trusted-fixture.mjs';

const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest,'HTTPS policy tests require real pinned browsers, never skip.');
let site,generated;const proof=[];
before(async()=>{
  site=await trustedFixture();const installed=JSON.parse(await readFile(manifest,'utf8'));
  generated=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['dist/backends/camoufox-options-worker.js'],{env:{...process.env,CAMOUFOX_INSTALL_DIR:installed.camoufox.directory},stdio:['pipe','pipe','pipe']});
    let text='',errors='';child.stdout.on('data',c=>text+=c);child.stderr.on('data',c=>errors+=c);child.on('error',reject);
    child.on('close',code=>code?reject(new Error(errors)):resolve(JSON.parse(text)));
    child.stdin.end(JSON.stringify({executable:join(installed.camoufox.directory,'camoufox'),headless:true}));
  });
});
after(async()=>{
  if(process.env.COLLECTOR_HTTPS_EVIDENCE)await writeFile(process.env.COLLECTOR_HTTPS_EVIDENCE,JSON.stringify({status:'CAPTURED',fixture:'temporary trusted HTTPS; original browser TLS verification retained',cases:proof},null,2)+'\n');
  await site?.close();
});
const limits={min_interval_ms:0,http_timeout_ms:5000,browser_timeout_ms:20000,run_timeout_ms:180000};
const pages=events=>events.filter(e=>e.type==='page_result').map(e=>e.data);
const recs=events=>events.filter(e=>e.type==='record_committed').map(e=>e.data);
const redirect=(to,status=302)=>'/redirect?'+new URLSearchParams({to,status:String(status)});
const page=(to,kind='fetch',method='GET')=>'/page?'+new URLSearchParams({to,kind,method});
async function drain(stream){const events=[];for await(const e of stream){eventSchema.parse(e);events.push(e)}return events;}
async function run(mode,paths,extra={},options={}){
  const config=validateConfig({schema_version:'4',source_id:'tls-policy',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],mode,session_ref:'test-'+createHash('sha256').update(JSON.stringify(extra)).digest('hex').slice(0,16),
    extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']},limits,...extra});
  if(mode==='stealth'){
    const session=new SessionStore();await session.open(site.root,config,'camoufox','152.0.4-beta.30');
    if(!session.state.config)session.state.config={...generated.config,certificates:[site.ca]};
    await session.save();await session.close();
  }
  const start=site.hits.length;
  const events=await drain(collect({schema_version:'4',source_id:config.source_id,seed_urls:paths.map(p=>site.base+p)},
    {source:config,data_dir:site.root,browser_manifest:manifest,...options}));
  const hits=site.hits.slice(start);proof.push({mode,paths,hits: hits.map(h=>({...h,host:h.host.replace(/:\d+$/,':PORT')})),pages:pages(events).map(p=>({status:p.page_status,error:p.error?.code??null})),status:events.at(-1)?.data.status});
  assert.ok(!JSON.stringify(events).includes('collector-guard.invalid'),'Control nonce must not enter events');
  assert.ok(!hits.some(h=>h.referer?.includes('collector-guard.invalid')),'Control URL must never reach target');
  return {events,hits};
}
for(const mode of ['browser','stealth']){
  test(`${mode}: trusted HTTPS redirects succeed with native TLS`,async()=>{
    const {events,hits}=await run(mode,[redirect(redirect('/ok',307),302)]);
    assert.equal(events.at(-1).data.status,'success',JSON.stringify(pages(events)));
    assert.equal(recs(events)[0].payload.title,'OK');assert.equal(hits.filter(h=>h.url==='/ok').length,1);
  });
  test(`${mode}: all five HTTPS redirect statuses stop before robots-denied target`,async()=>{
    const {events,hits}=await run(mode,[301,302,303,307,308].map(s=>redirect('/denied',s)));
    assert.equal(pages(events).length,5);assert.ok(pages(events).every(p=>p.error?.code==='POLICY_DENIED'),JSON.stringify(pages(events)));
    assert.equal(recs(events).length,0);assert.ok(!hits.some(h=>h.url==='/denied'));
  });
  test(`${mode}: HTTPS documents and frames cannot borrow resource hosts`,async()=>{
    const other=site.base.replace('127.0.0.1','127.0.0.2');
    const {events,hits}=await run(mode,[redirect(other+'/ok'),page(redirect(other+'/ok'),'frame')],
      {resource_hosts:['127.0.0.2'],allowed_private_addresses:['127.0.0.1','127.0.0.2'],browser:{wait_selector:'#done'}});
    assert.ok(pages(events).every(p=>p.error?.code==='POLICY_DENIED'),JSON.stringify(pages(events)));
    assert.ok(!hits.some(h=>h.host.startsWith('127.0.0.2')));
  });
  test(`${mode}: HTTPS credential redirect is blocked without logging credentials`,async()=>{
    const {events,hits}=await run(mode,['/secret-redirect']);
    assert.equal(pages(events)[0].error?.code,'POLICY_DENIED');assert.ok(!hits.some(h=>h.url.includes('api_key')));
    assert.ok(!JSON.stringify(events).includes('fixture-secret'));
  });
  test(`${mode}: HTTPS fetch and script redirects are checked before target dispatch`,async()=>{
    const {events,hits}=await run(mode,[page(redirect('/denied')),page(redirect('/denied'),'script')],{browser:{wait_selector:'#done'}});
    assert.ok(pages(events).every(p=>p.error?.code==='POLICY_DENIED'),JSON.stringify(pages(events)));
    assert.ok(!hits.some(h=>h.url==='/denied'));
  });
  test(`${mode}: HTTPS worker redirects succeed and enforce robots`,async()=>{
    const good=await run(mode,[page(redirect('/ok'),'worker')],{browser:{wait_selector:'#done'}});
    assert.equal(recs(good.events)[0]?.payload.title,'Worker OK',JSON.stringify(pages(good.events)));
    const bad=await run(mode,[page(redirect('/denied'),'worker')],{browser:{wait_selector:'#done'}});
    assert.equal(pages(bad.events)[0].error?.code,'POLICY_DENIED');assert.ok(!bad.hits.some(h=>h.url==='/denied'));
  });
  test(`${mode}: nested HTTPS frames follow allowed redirects`,async()=>{
    const {events}=await run(mode,[page(page(redirect('/ok'),'frame'),'frame')],{browser:{wait_selector:'#done'}});
    assert.equal(recs(events)[0]?.payload.title,'Frame OK',JSON.stringify(pages(events)));
    const opaque=await run(mode,[page(redirect('/ok'),'frame')+'&sandbox=1'],{browser:{wait_selector:'#done'}});
    assert.equal(recs(opaque.events)[0]?.payload.title,'Frame OK',JSON.stringify(pages(opaque.events)));
  });
  test(`${mode}: explicitly allowed cross-origin nested HTTPS frames remain usable`,async()=>{
    const other=site.base.replace('127.0.0.1','127.0.0.2');
    const config={session_ref:'cross-frame-session',allowed_hosts:['127.0.0.1','127.0.0.2'],allowed_private_addresses:['127.0.0.1','127.0.0.2'],browser:{wait_selector:'#done'}};
    const {events,hits}=await run(mode,[page(other+page(redirect('/ok'),'frame'),'frame')],config);
    assert.equal(recs(events)[0]?.payload.title,'Frame OK',JSON.stringify(pages(events)));
    assert.ok(!hits.some(h=>h.url==='/'),'Saving session must not navigate hidden origin pages');
    const again=await run(mode,[redirect(other+'/read-frame-state')],config);
    assert.equal(recs(again.events)[0]?.payload.title,'saved',JSON.stringify(pages(again.events)));
  });
  test(`${mode}: HTTPS redirect and per-page budgets stop before target`,async()=>{
    const single=await run(mode,['/ok'],{respect_robots_txt:false,limits:{...limits,max_browser_requests:1}});
    assert.equal(single.events.at(-1).data.status,'success',JSON.stringify(pages(single.events)));
    assert.equal(single.events.at(-1).data.counts.network_requests,1,'Proxy authentication retries must not count as extra target requests');
    const loop=await run(mode,['/loop'],{limits:{...limits,max_redirects:1}});
    assert.equal(pages(loop.events)[0].error?.code,'REDIRECT_LIMIT');assert.deepEqual(loop.hits.filter(h=>h.url.startsWith('/loop')).map(h=>h.url),['/loop','/loop?n=1']);
    const pageCap=await run(mode,[redirect('/ok')],{limits:{...limits,max_browser_requests:1}});
    assert.equal(pages(pageCap.events)[0].error?.code,'BUDGET_EXCEEDED');assert.ok(!pageCap.hits.some(h=>h.url==='/ok'));
    const resource=await run(mode,[page('/loop')],{limits:{...limits,max_redirects:1},browser:{wait_selector:'#done'}});
    assert.equal(pages(resource.events)[0].error?.code,'REDIRECT_LIMIT');assert.ok(!resource.hits.some(h=>h.url==='/loop?n=2'));
  });
  test(`${mode}: explicit robots opt-out still follows a permitted HTTPS redirect`,async()=>{
    const {events,hits}=await run(mode,[redirect('/denied')],{respect_robots_txt:false});
    assert.equal(events.at(-1).data.status,'success',JSON.stringify(pages(events)));assert.ok(hits.some(h=>h.url==='/denied'));assert.ok(!hits.some(h=>h.url==='/robots.txt'));
  });
  test(`${mode}: HTTPS redirect pacing survives a journal delay before dispatch`,async()=>{
    const original=RunStore.prototype.networkRequest;let calls=0;
    RunStore.prototype.networkRequest=function(){
      original.call(this);
      // robots.txt is first; delay the initial document after its pace timestamp.
      if(++calls===2)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,400);
    };
    try{
      const {events,hits}=await run(mode,[redirect('/ok')],{limits:{...limits,min_interval_ms:300}});
      assert.equal(events.at(-1).data.status,'success',JSON.stringify(pages(events)));
      const sent=hits.filter(h=>h.url!=='/robots.txt');assert.equal(sent.length,2);
      assert.ok(sent[1].time-sent[0].time>=270,JSON.stringify(sent));
    }finally{RunStore.prototype.networkRequest=original;}
  });
  test(`${mode}: HTTPS redirect pacing and explicit 307 read-only POST preserve body`,async()=>{
    const paced=await run(mode,[redirect('/ok')],{limits:{...limits,min_interval_ms:300}});
    assert.equal(paced.events.at(-1).data.status,'success');
    const sent=paced.hits.filter(h=>h.url!=='/robots.txt');assert.ok(sent[1].time-sent[0].time>=270,JSON.stringify(sent));
    const post=await run(mode,[page(redirect('/post-ok',307),'fetch','POST')],{browser:{wait_selector:'#done'},
      read_only_post_endpoints:[{host:'127.0.0.1',path_prefix:'/redirect'},{host:'127.0.0.1',path_prefix:'/post-ok'}]});
    assert.equal(recs(post.events)[0]?.payload.title,'POST OK',JSON.stringify(pages(post.events)));
    assert.ok(post.hits.some(h=>h.url==='/post-ok'&&h.method==='POST'));
    const denied=await run(mode,[page(redirect('/post-ok',307),'fetch','POST')],{browser:{wait_selector:'#done'},read_only_post_endpoints:[{host:'127.0.0.1',path_prefix:'/redirect'}]});
    assert.equal(pages(denied.events)[0].error?.code,'POLICY_DENIED');assert.ok(!denied.hits.some(h=>h.url==='/post-ok'));
  });
  test(`${mode}: pause during HTTPS redirect pacing resumes without stale guard state`,async()=>{
    const pause=new AbortController();const listener=hit=>{if(hit.url===redirect('/ok'))pause.abort()};site.listeners.add(listener);
    let stopped;try{stopped=await run(mode,[redirect('/ok')],{limits:{...limits,min_interval_ms:400}},{pause_signal:pause.signal})}finally{site.listeners.delete(listener)}
    assert.equal(stopped.events.at(-1).type,'run_paused',JSON.stringify(stopped.events.at(-1)));
    assert.ok(!stopped.hits.some(h=>h.url==='/ok'));const id=stopped.events[0].run_id;
    const resumed=await drain(resume(id,{data_dir:site.root,browser_manifest:manifest}));
    assert.equal(resumed.at(-1).data.status,'success',JSON.stringify(pages(resumed)));assert.equal(recs(resumed)[0]?.payload.title,'OK');
    assert.ok(resumed[0].seq>stopped.events.at(-1).seq);
  });
  test(`${mode}: cancelling an HTTPS redirect prevents the next hop`,async()=>{
    const cancel=new AbortController();const listener=hit=>{if(hit.url===redirect('/ok'))cancel.abort()};site.listeners.add(listener);
    try{const {events,hits}=await run(mode,[redirect('/ok')],{limits:{...limits,min_interval_ms:400}},{signal:cancel.signal});assert.equal(events.at(-1).data.status,'cancelled');assert.ok(!hits.some(h=>h.url==='/ok'));}finally{site.listeners.delete(listener)}
  });
}
test('Camoufox frozen fingerprint excludes temporary guard path and nonce',async()=>{
  await run('stealth',['/ok'],{session_ref:'fingerprint-check'});
  const path=join(site.root,'sessions','tls-policy','camoufox','fingerprint-check','state.json');
  const before=JSON.parse(await readFile(path,'utf8')).state.config;
  assert.equal(before['navigator.userAgent'],generated.config['navigator.userAgent']);
  assert.ok(!JSON.stringify(before).includes('web-collector-gate-'));assert.ok(!JSON.stringify(before).includes('collector-guard.invalid'));
  await run('stealth',['/ok'],{session_ref:'fingerprint-check'});assert.deepEqual(JSON.parse(await readFile(path,'utf8')).state.config,before);
});
