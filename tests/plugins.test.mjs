import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {spawn} from 'node:child_process';
import {collect,resume,readRun,exportRun,loadAdapterRegistry,validateConfig,eventSchema,recordSchema} from '../dist/index.js';
import {parsePlugin} from '../dist/adapters/plugin.js';
import {discoverPlugin} from '../dist/adapters/discover.js';
import {adapterManifest,defaultCode,pluginSource,moduleCode,validResult,discoveryFixture} from './plugin-fixture.mjs';
let root,site,n=0;
before(async()=>{root=await mkdtemp(join(tmpdir(),'collector-adapters-'));site=await discoveryFixture();});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
const drain=async iter=>{const out=[];for await(const event of iter){eventSchema.parse(event);out.push(event);}return out;};
const summary=events=>events.at(-1).data;
const records=events=>events.filter(e=>e.type==='record_committed').map(e=>recordSchema.parse(e.data));
const request=(path='/detail/1')=>({schema_version:'4',source_id:'discovery',seed_urls:[site.base+path]});
const setup=async args=>{const manifest=await adapterManifest(join(root,'plugin-'+(++n)),args);return {manifest,registry:await loadAdapterRegistry(manifest)};};
const run=async(registry,path='/detail/1',extra={},options={})=>drain(collect(request(path),{source:pluginSource(extra),data_dir:root,adapter_registry:registry,...options}));
const page={url:'http://127.0.0.1/detail/1',status:200,media_type:'text/html',text:'<h1>Detail</h1>',retry_after:null};
const unit=async(body,extra={})=>{const {registry}=await setup({code:moduleCode(body)});return parsePlugin(page,validateConfig(pluginSource(extra)),registry.resolve('mixed-pages','1.0.0'),new AbortController().signal);};

test('plugin parses mixed JSON listings and HTML details with seeds, pagination, atomic core records and export',async()=>{
  const {registry}=await setup({seeds:[site.base+'/plugin-list']});
  const events=await drain(collect(undefined,{source:pluginSource({extraction:{adapter:'plugin',id:'mixed-pages',version:'1.0.0',options:{title_prefix:'Job: '},required_fields:['title']}}),data_dir:root,adapter_registry:registry}));
  assert.equal(summary(events).status,'success',JSON.stringify(events));assert.equal(summary(events).counts.succeeded_pages,4);
  assert.deepEqual(records(events).map(r=>r.payload.title).sort(),['Job: /detail/1','Job: /detail/2']);
  assert.equal(events[0].data.source_adapter.sha256,registry.resolve('mixed-pages','1.0.0').binding.sha256);
  assert.equal(events.filter(e=>e.type==='page_result'&&e.data.validation==='valid_empty').length,2);
  for(const format of ['jsonl','json','csv'])assert.equal((await exportRun(events[0].run_id,{data_dir:root,format})).records,2);
});
test('registry reads inert pinned snapshots; missing registration and absent seeds fail before networking',async()=>{
  const hits=site.hits.length;
  await assert.rejects(()=>run(undefined),{code:'CAPABILITY_UNAVAILABLE'});
  const {registry}=await setup({code:'throw new Error("not evaluated during load");'});
  await assert.rejects(()=>drain(collect(undefined,{source:pluginSource(),data_dir:root,adapter_registry:registry})),{code:'CONFIG_INVALID'});
  assert.equal(site.hits.length,hits);assert.ok(registry.resolve('mixed-pages','1.0.0'));
});
test('registry rejects bad hashes, duplicate IDs, outside paths, symlink escapes and invalid UTF-8',async()=>{
  const {manifest}=await setup();const original=JSON.parse(await readFile(manifest,'utf8'));
  for(const mutate of [m=>m.adapters[0].sha256='0'.repeat(64),m=>m.adapters.push(m.adapters[0]),m=>m.adapters[0].module='../escape.mjs',m=>m.adapters[0].module='/absolute.mjs']){
    const m=structuredClone(original);mutate(m);await writeFile(manifest,JSON.stringify(m));await assert.rejects(()=>loadAdapterRegistry(manifest),{code:'CONFIG_INVALID'});
  }
  const outside=join(root,'outside.mjs');await writeFile(outside,defaultCode);await symlink(outside,join(dirname(manifest),'escape.mjs'));
  original.adapters[0].module='escape.mjs';await writeFile(manifest,JSON.stringify(original));await assert.rejects(()=>loadAdapterRegistry(manifest),{code:'CONFIG_INVALID'});
  await writeFile(manifest,Buffer.from([0xff]));await assert.rejects(()=>loadAdapterRegistry(manifest),{code:'CONFIG_INVALID'});
  await assert.rejects(()=>loadAdapterRegistry('relative/adapters.json'),{code:'CONFIG_INVALID'});
});
test('loaded code is immutable even if the module file changes; ordinary imported dependencies are refused',async()=>{
  const {manifest,registry}=await setup();await writeFile(join(dirname(manifest),'adapter.mjs'),'throw new Error("changed");');
  assert.equal(summary(await run(registry)).status,'success');await assert.rejects(()=>loadAdapterRegistry(manifest),{code:'CONFIG_INVALID'});
  await assert.rejects(()=>unit("await import('node:fs');return "+validResult),{code:'PARSE_ERROR'});
  await assert.rejects(()=>unit("await import('./helper.mjs');return "+validResult),{code:'PARSE_ERROR'});
});
test('metadata mismatch and raw plugin exceptions are sanitized; stdout cannot corrupt NDJSON',async()=>{
  const {registry}=await setup({code:defaultCode.replace("version: '1.0.0'","version: '2.0.0'")});
  const bad=await run(registry);assert.equal(summary(bad).status,'failed');assert.equal(records(bad).length,0);
  const failure=await setup({code:moduleCode("console.log('fixture-secret');throw new Error('fixture-secret');")});
  const events=await run(failure.registry);assert.equal(summary(events).errors.PARSE_ERROR,1);assert.ok(!JSON.stringify(events).includes('fixture-secret'));
  const good=await unit("console.log('fixture-secret');console.error('fixture-secret');return "+validResult);assert.equal(good.records.length,1);
});
test('strict result contract refuses invalid empty claims, forged metadata, non-JSON values and excessive structures',async()=>{
  const bodies=[
    "return {api_version:'1',validation:'valid',records:[],links:[]}",
    "return {api_version:'1',validation:'valid_empty',records:[{id:1,payload:{title:'x'}}],links:[]}",
    "return {..."+validResult+",run_id:'forged'}",
    ...['NaN','undefined','new Date()','()=>1','1n','Object.create({title:"x"})','{get title(){return "x"}}','[,,]'].map(v=>`return {api_version:'1',validation:'valid',records:[{id:1,payload:{title:'x',extra:${v}}}],links:[]}`),
    "const p={title:'x'};p.self=p;return {api_version:'1',validation:'valid',records:[{id:1,payload:p}],links:[]}",
    "let p={};for(let i=0;i<60;i++)p={x:p};return {api_version:'1',validation:'valid',records:[{id:1,payload:p}],links:[]}",
  ];
  for(const body of bodies)await assert.rejects(()=>unit(body),{code:'PARSE_ERROR'},body);
  await assert.rejects(()=>unit('return '+validResult,{limits:{max_adapter_output_bytes:20}}),{code:'PARSE_ERROR'});
});
test('options are bounded plain JSON and helper rules cannot recursively invoke another plugin',async()=>{
  const options={};options.self=options;
  assert.throws(()=>validateConfig(pluginSource({extraction:{adapter:'plugin',id:'mixed-pages',version:'1.0.0',options}})),{code:'CONFIG_INVALID'});
  assert.throws(()=>validateConfig(pluginSource({discovery:{next_selector:'.next'}})),{code:'CONFIG_INVALID'});
  assert.throws(()=>validateConfig(pluginSource({browser:{wait_selector:'['}})),{code:'CONFIG_INVALID'});
  await assert.rejects(()=>unit("context.extract({adapter:'plugin',id:'x',version:'1'});return "+validResult),{code:'PARSE_ERROR'});
  await assert.rejects(()=>unit("context.options.changed=true;return "+validResult),{code:'PARSE_ERROR'});
});
test('core required fields, duplicate identities and per-page record budget fail without partial writes',async()=>{
  for(const [body,extra,code] of [
    ["return {api_version:'1',validation:'valid',records:[{id:1,payload:{title:' '}}],links:[]}",{},'CONTENT_INVALID'],
    ["return {api_version:'1',validation:'valid',records:[{id:1,payload:{title:'a'}},{id:'1',payload:{title:'b'}}],links:[]}",{},'CONTENT_INVALID'],
    ["return {api_version:'1',validation:'valid',records:[{id:1,payload:{title:'a'}},{id:2,payload:{title:'b'}}],links:[]}",{limits:{min_interval_ms:0,max_records_per_page:1}},'BUDGET_EXCEEDED'],
  ]){
    const {registry}=await setup({code:moduleCode(body)}),events=await run(registry,'/detail/1',extra);
    assert.equal(summary(events).status,'failed');assert.equal(summary(events).counts.records,0);assert.equal(summary(events).errors[code],1);
    assert.equal((await readFile(join(root,summary(events).output.records),'utf8')).trim(),'');
  }
});
test('candidate scope, credentials, paths, fragments, ambiguity and discovery caps remain core-controlled',async()=>{
  const source=validateConfig(pluginSource({discovery:{include_path_prefixes:['/detail/']},limits:{max_links_per_page:6}}));
  const candidates=[{url:'/detail/2?api_key=fixture-secret',kind:'next'},...['/detail/2','http://other.invalid/detail/3','/outside','#frag','','/detail/4'].map(url=>({url,kind:'link'}))];
  const batch=discoverPlugin(page,source,candidates);assert.equal(batch.urls.length,1);assert.equal(batch.stats.excluded_scope,4);assert.equal(batch.stats.invalid_urls,1);assert.equal(batch.stats.pagination_rejected,1);assert.equal(batch.stats.link_limited,1);
  assert.throws(()=>discoverPlugin(page,source,[{url:'/a',kind:'next'},{url:'/b',kind:'next'}]),{code:'CONTENT_INVALID'});
  const {registry}=await setup({code:moduleCode('return {...'+validResult+",links:[{url:'/detail/1',kind:'next'}]}")});
  const events=await run(registry);assert.equal(summary(events).stop_reason,'pagination_loop');assert.equal(summary(events).counts.attempts,1);
});
test('plugin detail discovery obeys depth, queue, link and page budgets',async()=>{
  const {registry}=await setup();
  for(const [limits,reason] of [[{max_depth:0},'max_depth'],[{max_queued_urls:1},'max_queued_urls'],[{max_links_per_page:1},'max_links_per_page'],[{max_pages:1},'max_pages']]){
    const events=await run(registry,'/plugin-list',{limits:{min_interval_ms:0,...limits}});
    assert.equal(summary(events).stop_reason,reason);assert.equal(summary(events).coverage,'capped');assert.notEqual(summary(events).status,'success');
  }
});
test('worker deadlines terminate synchronous loops; pause and cancellation terminate active workers',async()=>{
  const {registry}=await setup({code:moduleCode('while(true){}')});const entry=registry.resolve('mixed-pages','1.0.0');
  let ticks=0;const interval=setInterval(()=>ticks++,10);
  try{
    await assert.rejects(()=>parsePlugin(page,validateConfig(pluginSource({limits:{adapter_timeout_ms:700}})),entry,new AbortController().signal),{code:'TIMEOUT'});
    assert.ok(ticks>10,'main event loop remains responsive');
    const control=new AbortController();const timer=setTimeout(()=>control.abort(),300);
    try{await assert.rejects(()=>parsePlugin(page,validateConfig(pluginSource()),entry,control.signal),{code:'CANCELLED'});}finally{clearTimeout(timer);}
    for(const pauseMode of [true,false]){
      const control=new AbortController(),events=[];let timer;
      try{for await(const e of collect(request(),{source:pluginSource(),data_dir:root,adapter_registry:registry,[pauseMode?'pause_signal':'signal']:control.signal})){
        events.push(e);if(e.type==='attempt_started')timer=setTimeout(()=>control.abort(),700);
      }}finally{clearTimeout(timer);}
      assert.equal(summary(events).lifecycle_state,pauseMode?'paused':'cancelled');assert.equal(summary(events).counts.records,0);
      if(pauseMode)assert.equal(summary(events).counts.pending_pages,1);
    }
  }finally{clearInterval(interval);}
});
test('plugin timeout and cumulative run deadline produce bounded failed runs',async()=>{
  const {registry}=await setup({code:moduleCode('while(true){}')});
  const timed=await run(registry,'/detail/1',{limits:{min_interval_ms:0,adapter_timeout_ms:600,run_timeout_ms:10000}});
  assert.equal(summary(timed).errors.TIMEOUT,1);assert.equal(summary(timed).counts.attempts,1);
  const budget=await run(registry,'/detail/1',{limits:{min_interval_ms:0,adapter_timeout_ms:5000,run_timeout_ms:1200}});
  assert.equal(summary(budget).stop_reason,'run_timeout');assert.equal(summary(budget).counts.records,0);
});
test('resume binds exact selected code, version and seeds; relocation preserves valid resumes without re-fetch',async()=>{
  const {registry}=await setup({seeds:[site.base+'/plugin-list']});const pause=new AbortController(),events=[];
  for await(const e of collect(undefined,{source:pluginSource(),data_dir:root,adapter_registry:registry,pause_signal:pause.signal})){
    events.push(e);if(e.type==='page_result')pause.abort();
  }
  const first=summary(events);assert.equal(first.lifecycle_state,'paused');assert.equal(first.counts.pending_pages,2);
  const hits=site.hits.length;
  const badCode=await setup({code:defaultCode+'\n// changed',seeds:[site.base+'/plugin-list']});
  const badSeeds=await setup({seeds:[site.base+'/detail/1']});
  const badVersion=await setup({version:'2.0.0',seeds:[site.base+'/plugin-list']});
  for(const adapter_registry of [undefined,badCode.registry,badSeeds.registry,badVersion.registry]){
    await assert.rejects(()=>drain(resume(first.run_id,{data_dir:root,adapter_registry})),{code:'RESUME_INCOMPATIBLE'});
    assert.equal((await readRun(first.run_id,{data_dir:root})).seq,first.seq);
  }
  assert.equal(site.hits.length,hits);
  const moved=await setup({seeds:[site.base+'/plugin-list']});
  const resumed=await drain(resume(first.run_id,{data_dir:root,adapter_registry:moved.registry}));
  assert.equal(summary(resumed).status,'success');assert.equal(summary(resumed).counts.records,2);assert.equal(summary(resumed).counts.attempts,4);
  assert.ok(!site.hits.slice(hits).includes('/plugin-list'));assert.ok(resumed[0].seq>first.seq);
});
test('CLI validates manifest without execution and discards plugin stdout/stderr in collect',async()=>{
  const {manifest}=await setup({code:moduleCode("console.log('fixture-secret');console.error('fixture-secret');return "+validResult),seeds:[site.base+'/detail/1']});
  const source=join(dirname(manifest),'source.json');await writeFile(source,JSON.stringify(pluginSource()));
  const cli=async command=>new Promise((resolve,reject)=>{
    const args=['dist/cli/index.js',command,'--source',source,'--adapters',manifest,...(command==='collect'?['--data-dir',root]:[])];
    const child=spawn(process.execPath,args);let stdout='',stderr='';const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('CLI timeout'));},15000);
    child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('error',reject);child.on('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});
  });
  const validated=await cli('validate');assert.equal(validated.code,0);assert.equal(JSON.parse(validated.stdout).source_adapter.id,'mixed-pages');
  const result=await cli('collect');assert.equal(result.code,0,result.stderr);assert.ok(!result.stdout.includes('fixture-secret'));assert.ok(!result.stderr.includes('fixture-secret'));
  assert.equal(summary(result.stdout.trim().split('\n').map(JSON.parse)).status,'success');
});

test('HTTP challenges and authorization statuses cannot be laundered by a plugin returning valid data',async()=>{
  const {fixture}=await import('./fixture.mjs'),web=await fixture();
  try{
    const {registry}=await setup({code:moduleCode('return '+validResult)});
    for(const [path,code] of [['/challenge','BLOCKED'],['/status/401','AUTH_REQUIRED'],['/status/429','RATE_LIMITED']]){
      const events=await drain(collect({schema_version:'4',source_id:'discovery',seed_urls:[web.base+path]},{source:pluginSource(),data_dir:root,adapter_registry:registry}));
      assert.equal(records(events).length,0);assert.equal(events.find(e=>e.type==='attempt_result').data.error.code,code);
      assert.notEqual(summary(events).status,'success');
    }
  }finally{await web.close();}
});
test('plugins reuse JSON and RSS helpers, preserving stable identity and falsy payload values',async()=>{
  const {registry}=await setup({code:moduleCode("const records=context.extract(context.options.rule);return {api_version:'1',validation:records.length?'valid':'valid_empty',records,links:[]}")});
  for(const [media_type,text,rule,expected] of [
    ['application/json','{"items":[{"id":0,"title":"JSON","price":0}]}',{adapter:'json',records_path:['items'],fields:{id:['id'],title:['title'],price:['price']},required_fields:['title'],id_field:'id'},'0'],
    ['application/rss+xml','<rss version="2.0"><channel><title>Feed</title><link>https://example.com</link><description>Feed</description><item><guid isPermaLink="false">rss-one</guid><title>RSS</title></item></channel></rss>',{adapter:'feed'},'rss-one'],
  ]){
    const result=await parsePlugin({...page,media_type,text},validateConfig(pluginSource({extraction:{adapter:'plugin',id:'mixed-pages',version:'1.0.0',options:{rule}}})),registry.resolve('mixed-pages','1.0.0'),new AbortController().signal);
    assert.equal(result.records[0].id,expected);if(expected==='0')assert.equal(result.records[0].payload.price,0);
  }
});
test('worker does not inherit environment values, and excessive plugin logging is bounded',async()=>{
  process.env.COLLECTOR_ADAPTER_TEST_SECRET='fixture-secret';
  try{
    const value=await unit("return {api_version:'1',validation:'valid',records:[{id:null,payload:{title:process.env.COLLECTOR_ADAPTER_TEST_SECRET??'absent'}}],links:[]}");
    assert.equal(value.records[0].payload.title,'absent');
  }finally{delete process.env.COLLECTOR_ADAPTER_TEST_SECRET;}
  await assert.rejects(()=>unit("while(true)console.log('x'.repeat(10000))",{limits:{adapter_timeout_ms:5000}}),{code:'PARSE_ERROR'});
});
