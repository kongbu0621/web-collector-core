import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {collect,resume,readRun,validateConfig,CollectorError} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {discoveryFixture,discoverySource,jsonExtraction} from './discovery-fixture.mjs';
let site,root;
before(async()=>{site=await discoveryFixture();root=await mkdtemp(join(tmpdir(),'collector-discovery-'));});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
const request=path=>({schema_version:'4',source_id:'discovery',seed_urls:[site.base+path]});
const drain=async iter=>{const events=[];for await(const e of iter)events.push(e);return events;};
const run=(path,extra={},options={})=>drain(collect(request(path),{source:discoverySource(extra),data_dir:root,...options}));
const pages=events=>events.filter(e=>e.type==='page_result').map(e=>e.data);
const records=events=>events.filter(e=>e.type==='record_committed').map(e=>e.data);
const summary=events=>events.at(-1).data;
test('HTML next pages preserve business queries and stay at their original discovery depth',async()=>{
  const events=await run('/pages',{discovery:{next_selector:'.next'},limits:{min_interval_ms:0,max_depth:0}});
  assert.deepEqual(records(events).map(r=>r.payload.title),['Page 1','Page 2','Page 3']);
  assert.deepEqual(pages(events).map(p=>p.depth),[0,0,0]);assert.equal(summary(events).status,'success');
  assert.equal(summary(events).counts.requested_pages,1);assert.equal(summary(events).counts.unique_pages,3);assert.equal(summary(events).discovery.enqueued,2);
});
test('validated empty listings discover detail pages with one extraction mapping',async()=>{
  const events=await run('/listing',{discovery:{link_selectors:['.detail'],next_selector:'.next'},extraction:{adapter:'html',item_selector:'article',empty_selector:'#listing',fields:{title:{selector:'h1'}},required_fields:['title']}});
  assert.equal(summary(events).counts.succeeded_pages,4);assert.equal(records(events).length,2);assert.equal(pages(events).filter(p=>p.validation==='valid_empty').length,2);
});
test('discovery filters scoped, credential and fragment URLs without leaking or requesting them',async()=>{
  const start=site.hits.length,events=await run('/links',{discovery:{link_selectors:['.detail'],include_path_prefixes:['/detail/']}});
  assert.equal(summary(events).discovery.enqueued,1);assert.equal(summary(events).discovery.duplicates,1);
  assert.equal(summary(events).discovery.excluded_scope,4);assert.equal(summary(events).discovery.invalid_urls,1);
  assert.ok(!JSON.stringify(events).includes('fixture-secret'));assert.ok(!site.hits.slice(start).some(h=>h.includes('api_key')||h==='/outside'));
});
test('pagination loop stops with capped partial coverage, while unique infinite pages obey max_pages',async()=>{
  const loop=await run('/loop?page=1',{discovery:{next_selector:'.next'}});
  assert.equal(summary(loop).counts.attempts,2);assert.equal(summary(loop).stop_reason,'pagination_loop');assert.equal(summary(loop).status,'partial');
  const capped=await run('/infinite',{discovery:{next_selector:'.next'},limits:{min_interval_ms:0,max_pages:3}});
  assert.equal(summary(capped).counts.attempts,3);assert.equal(summary(capped).counts.pending_pages,1);assert.equal(summary(capped).stop_reason,'max_pages');
});
test('depth, per-page discovery and global queue ceilings are independently enforced',async()=>{
  const depth=await run('/depth',{discovery:{link_selectors:['.detail']},limits:{min_interval_ms:0,max_depth:1}});
  assert.equal(summary(depth).counts.attempts,2);assert.equal(summary(depth).stop_reason,'max_depth');
  const links=await run('/fanout',{discovery:{link_selectors:['.detail']},limits:{min_interval_ms:0,max_links_per_page:3}});
  assert.equal(summary(links).counts.unique_pages,4);assert.equal(summary(links).discovery.link_limited,17);assert.equal(summary(links).stop_reason,'max_links_per_page');
  const queue=await run('/fanout',{discovery:{link_selectors:['.detail']},limits:{min_interval_ms:0,max_queued_urls:2}});
  assert.equal(summary(queue).counts.unique_pages,2);assert.equal(summary(queue).discovery.queue_limited,19);assert.equal(summary(queue).stop_reason,'max_queued_urls');
});
test('discovery resolves final redirect URL and HTML base; ambiguous next targets fail atomically',async()=>{
  const good=await run('/redirect-list',{discovery:{next_selector:'.next'}});assert.equal(records(good)[1].url,site.base+'/content/two');
  const bad=await run('/ambiguous',{discovery:{next_selector:'.next'}});assert.equal(summary(bad).status,'failed');assert.equal(records(bad).length,0);assert.equal(summary(bad).counts.unique_pages,1);
});
test('JSON cursor zero, null termination, repeated cursors and next URL are distinct',async()=>{
  const extra={extraction:jsonExtraction,discovery:{json_cursor:{path:['next_cursor'],parameter:'cursor'}}};
  const good=await run('/json-cursor?category=jobs',extra);assert.equal(summary(good).counts.attempts,3);assert.equal(records(good)[1].source_record_id,'0');assert.ok(pages(good).every(p=>p.url.includes('category=jobs')));
  const loop=await run('/json-loop?cursor=0',extra);assert.equal(summary(loop).counts.attempts,1);assert.equal(summary(loop).stop_reason,'pagination_loop');
  const next=await run('/json-next',{extraction:jsonExtraction,discovery:{json_next_path:['next']}});assert.equal(records(next).length,2);assert.equal(summary(next).status,'success');
});
test('paused pagination restores discovered work, depth and dedup without re-fetching committed pages',async()=>{
  const pause=new AbortController(),start=site.hits.length,events=[];
  for await(const e of collect(request('/pages'),{source:discoverySource({discovery:{next_selector:'.next'}}),data_dir:root,pause_signal:pause.signal})){events.push(e);if(e.type==='record_committed')pause.abort();}
  const first=summary(events);assert.equal(first.lifecycle_state,'paused');assert.equal(first.counts.pending_pages,1);
  const resumed=await drain(resume(first.run_id,{data_dir:root}));assert.equal(summary(resumed).counts.records,3);assert.equal(summary(resumed).counts.attempts,3);
  assert.equal(site.hits.slice(start).filter(p=>p==='/pages').length,1);assert.deepEqual(await readRun(first.run_id,{data_dir:root}),summary(resumed));
});
test('interruption between durable discovery and scheduler enqueue is recoverable',async()=>{
  const original=RunStore.prototype.commitPage;let id;
  RunStore.prototype.commitPage=async function(...args){const result=await original.apply(this,args);throw new CollectorError('STORAGE_ERROR','test','Interruption after durable discovery');};
  try {await assert.rejects(async()=>{for await(const e of collect(request('/pages'),{source:discoverySource({discovery:{next_selector:'.next'}}),data_dir:root}))id??=e.run_id;},{code:'STORAGE_ERROR'});}
  finally{RunStore.prototype.commitPage=original;}
  const hits=site.hits.length,events=await drain(resume(id,{data_dir:root}));assert.equal(summary(events).status,'success');assert.equal(summary(events).counts.records,3);assert.ok(!site.hits.slice(hits).includes('/pages'));
  const disk=(await readFile(join(root,summary(events).output.records),'utf8')).trim().split('\n');assert.equal(disk.length,3);
});
test('invalid cross-adapter, malformed selectors, unsafe cursor and excessive seed configurations are refused',async()=>{
  for(const discovery of [{next_selector:'['},{json_next_path:['next']},{include_path_prefixes:['//other']}])assert.throws(()=>validateConfig(discoverySource({discovery})),{code:'CONFIG_INVALID'});
  assert.throws(()=>validateConfig(discoverySource({extraction:jsonExtraction,discovery:{json_cursor:{path:['next'],parameter:'access_token'}}})),{code:'CONFIG_INVALID'});
  await assert.rejects(()=>drain(collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/pages',site.base+'/listing']},{source:discoverySource({limits:{max_queued_urls:1}}),data_dir:root})),{code:'CONFIG_INVALID'});
});

test('SIGKILL during a paginated CLI run preserves its discovered next page',async()=>{
  const configPath=join(root,'kill-source.json'),requestPath=join(root,'kill-request.json');
  await writeFile(configPath,JSON.stringify(discoverySource({discovery:{next_selector:'.next'}})));await writeFile(requestPath,JSON.stringify(request('/pages')));
  let id;
  await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['dist/cli/index.js','collect','--source',configPath,'--request',requestPath,'--data-dir',root]);let text='',stderr='';
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('CLI timeout'));},10000);
    child.stderr.on('data',chunk=>stderr+=chunk);child.stdout.on('data',chunk=>{text+=chunk;while(text.includes('\n')){const n=text.indexOf('\n'),line=text.slice(0,n);text=text.slice(n+1);if(line){const e=JSON.parse(line);id??=e.run_id;if(e.type==='record_committed')child.kill('SIGKILL');}}});
    child.on('error',reject);child.on('close',(_code,signal)=>{clearTimeout(timer);signal==='SIGKILL'&&id?resolve():reject(new Error(stderr));});
  });
  const hits=site.hits.length,events=await drain(resume(id,{data_dir:root}));
  assert.equal(summary(events).status,'success');assert.equal(summary(events).counts.records,3);assert.equal(summary(events).counts.attempts,3);assert.ok(!site.hits.slice(hits).includes('/pages'));
});

test('a rejected next-page target cannot silently report complete pagination',async()=>{
  const start=site.hits.length,events=await run('/next-rejected',{discovery:{next_selector:'.next'}});
  assert.equal(summary(events).status,'partial');assert.equal(summary(events).coverage,'capped');assert.equal(summary(events).stop_reason,'pagination_target_rejected');
  assert.equal(records(events).length,1);assert.ok(!JSON.stringify(events).includes('fixture-secret'));assert.ok(!site.hits.slice(start).some(p=>p.includes('api_key')));
});


test('JSON link discovery applies its shared scope and candidate cap; malformed arrays fail without committing',async()=>{
  const source={extraction:jsonExtraction,discovery:{json_links_path:['links']},limits:{min_interval_ms:0,max_links_per_page:4}};
  const events=await run('/json-links',source);
  assert.equal(records(events).length,2);assert.equal(summary(events).discovery.duplicates,1);
  assert.equal(summary(events).discovery.excluded_scope,1);assert.equal(summary(events).discovery.invalid_urls,1);
  assert.equal(summary(events).discovery.link_limited,1);assert.equal(summary(events).stop_reason,'max_links_per_page');
  assert.ok(!JSON.stringify(events).includes('fixture-secret'));
  const bad=await run('/json-links?bad=1',source);assert.equal(summary(bad).status,'failed');assert.equal(records(bad).length,0);assert.equal(summary(bad).counts.unique_pages,1);
});


test('a rejected JSON next-page candidate still consumes its per-page discovery slot',async()=>{
  const events=await run('/json-next-rejected',{extraction:jsonExtraction,discovery:{json_next_path:['next'],json_links_path:['links']},limits:{min_interval_ms:0,max_links_per_page:1}});
  assert.equal(summary(events).counts.attempts,1);assert.equal(summary(events).discovery.enqueued,0);
  assert.equal(summary(events).discovery.pagination_rejected,1);assert.equal(summary(events).discovery.link_limited,1);
  assert.equal(summary(events).stop_reason,'pagination_target_rejected');assert.equal(records(events).length,1);
});
