import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {collect,resume,exportRun,validateConfig} from '../dist/index.js';
import {feedFixture,feedSource} from './feed-fixture.mjs';
let root,site;
before(async()=>{root=await mkdtemp(join(tmpdir(),'collector-feed-'));site=await feedFixture();});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
const run=async(paths,extra={})=>{const events=[];for await(const e of collect({schema_version:'4',source_id:'feed-fixture',seed_urls:paths.map(p=>site.base+p)},{source:feedSource(extra),data_dir:root}))events.push(e);return events;};
const records=events=>events.filter(e=>e.type==='record_committed').map(e=>e.data);
const summary=events=>events.at(-1).data;
test('RSS 2.0 maps IDs, Unicode, namespaces, content, dates and relative links through real HTTP',async()=>{
 const e=await run(['/rss']),r=records(e)[0];assert.equal(summary(e).status,'success');assert.equal(r.source_record_id,'0');assert.equal(r.payload.title,'工具 & Café');assert.equal(r.payload.content,'<p>完整正文</p>');assert.equal(r.payload.link,site.base+'/jobs/1');assert.deepEqual(r.payload.authors,['作者']);assert.deepEqual(r.payload.categories,['Code']);assert.equal(r.payload.published,'Fri, 11 Dec 2026 08:00:00 +0800');assert.equal(r.published_at,null);
});
test('Atom namespaces and inherited xml:base resolve alternate links, author and XHTML body',async()=>{
 const e=await run(['/atom']),r=records(e)[0];assert.equal(summary(e).status,'success');assert.equal(r.source_record_id,'urn:job:1');assert.equal(r.payload.link,site.base+'/news/1');assert.deepEqual(r.payload.authors,['Feed Author']);assert.match(r.payload.content,/<b[^>]*>bold<\/b>/);assert.equal(r.payload.content_type,'xhtml');assert.equal(r.payload.published,'2026-12-10T23:00:00Z');
});
test('RSS without GUID uses link identity or the documented URL/position fallback',async()=>{
 const e=await run(['/no-id']),r=records(e);assert.equal(r.length,2);assert.equal(r[0].source_record_id,site.base+'/jobs/2');assert.equal(r[1].source_record_id,null);assert.equal(r[1].payload.title,null);assert.equal(r[1].payload.content,'Description only');
});
test('standard empty RSS and Atom feeds succeed; an empty wrong envelope does not',async()=>{
 for(const path of ['/empty-rss','/empty-atom']){const e=await run([path]);assert.equal(summary(e).status,'success');assert.equal(records(e).length,0);assert.equal(e.find(e=>e.type==='page_result').data.validation,'valid_empty');}
 const bad=await run(['/empty-invalid']);assert.equal(summary(bad).status,'failed');
});
test('stable feed IDs preserve keys while changed content produces a new hash',async()=>{
 const a=records(await run(['/rss']))[0],b=records(await run(['/changed']))[0];assert.equal(a.record_key,b.record_key);assert.notEqual(a.content_hash,b.content_hash);
 const repeated=await run(['/rss','/changed']);assert.equal(records(repeated).length,2);
});
test('feed field mapping and required-field validation remain caller controlled',async()=>{
 const mapped=await run(['/rss'],{extraction:{adapter:'feed',fields:{heading:'title',body:'content'},required_fields:['heading']}});assert.deepEqual(Object.keys(records(mapped)[0].payload),['heading','body']);
 const failed=await run(['/rss'],{extraction:{adapter:'feed',fields:{updated:'updated'},required_fields:['updated']}});assert.equal(summary(failed).status,'failed');assert.equal(records(failed).length,0);
 for(const source of [feedSource({mode:'auto'}),feedSource({discovery:{}}),feedSource({extraction:{adapter:'feed',fields:{x:'arbitrary'}}})])assert.throws(()=>validateConfig(source),{code:'CONFIG_INVALID'});
});
test('DTD, external entities and entity expansion are rejected without extra requests',async()=>{
 const start=site.hits.length;
 for(const path of ['/entity','/billion','/undefined-entity']){const e=await run([path]);assert.equal(summary(e).status,'failed');assert.equal(records(e).length,0);assert.ok(!JSON.stringify(e).includes('EXPANSION'));}
 assert.ok(!site.hits.slice(start).some(path=>path.includes('must-not-fetch')));
});
test('malformed XML, wrong media/root/namespace, duplicate IDs and incomplete items fail atomically',async()=>{
 for(const path of ['/malformed','/truncated','/wrong-root','/wrong-namespace','/wrong-media','/duplicate','/missing-item','/rss1','/credentials']){
  const e=await run([path]);assert.equal(summary(e).status,'failed',path);assert.equal(records(e).length,0,path);assert.ok(!JSON.stringify(e).includes('fixture-secret'));
 }
});
test('XML depth and record count budgets reject oversized feeds',async()=>{
 for(const [path,extra] of [['/deep',{}],['/too-many',{limits:{max_records_per_page:2,min_interval_ms:0}}]]){
  const e=await run([path],extra);assert.equal(summary(e).status,'failed');assert.equal(summary(e).errors.BUDGET_EXCEEDED,1);assert.equal(records(e).length,0);
 }
});
test('Atom external content and entry links remain metadata, never implicit network requests',async()=>{
 const start=site.hits.length,e=await run(['/external-content']),r=records(e)[0];assert.equal(r.payload.content,null);assert.equal(r.payload.content_url,site.base+'/must-not-fetch');assert.ok(!site.hits.slice(start).includes('/must-not-fetch'));
});
test('feed runs pause/resume and export lossless records through the existing journal',async()=>{
 const pause=new AbortController(),initial=[];
 for await(const e of collect({schema_version:'4',source_id:'feed-fixture',seed_urls:[site.base+'/rss',site.base+'/atom']},{source:feedSource(),data_dir:root,pause_signal:pause.signal})){initial.push(e);if(e.type==='record_committed')pause.abort();}
 assert.equal(summary(initial).lifecycle_state,'paused');const id=initial[0].run_id,out=[];for await(const e of resume(id,{data_dir:root}))out.push(e);assert.equal(summary(out).counts.records,2);
 const report=await exportRun(id,{data_dir:root,format:'json'});const decoded=JSON.parse(await readFile(join(root,report.path),'utf8'));assert.equal(decoded.length,2);assert.equal(decoded[0].payload.content,'<p>完整正文</p>');
});


test('XML 1.0 rejects literal control characters while preserving valid supplementary Unicode',async()=>{
 const bad=await run(['/control']);assert.equal(summary(bad).status,'failed');assert.equal(summary(bad).errors.PARSE_ERROR,1);
 const good=await run(['/unicode']);assert.equal(records(good)[0].payload.title,'Valid 😀 中文');
});


test('XHTML namespace serialization is bounded after expansion, before records can commit',async()=>{
 const e=await run(['/expanded'],{limits:{min_interval_ms:0,max_response_bytes:8000}});
 assert.equal(summary(e).status,'failed');assert.equal(summary(e).errors.BUDGET_EXCEEDED,1);assert.equal(records(e).length,0);
});
