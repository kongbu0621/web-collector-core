import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,resume,exportRun} from '../../dist/index.js';
import {discoveryFixture,discoverySource} from '../discovery-fixture.mjs';
const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;assert.ok(manifest,'Real browser manifest is required; no skips.');
let site,root;
before(async()=>{site=await discoveryFixture();root=await mkdtemp(join(tmpdir(),'collector-browser-pagination-'));});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
for(const mode of ['browser','stealth'])test(`${mode}: rendered next links survive pause/resume and export the complete result`,async()=>{
  const source=discoverySource({mode,browser:{wait_selector:'h1'},discovery:{next_selector:'.next'},limits:{min_interval_ms:0,browser_timeout_ms:20000,run_timeout_ms:90000}});
  const pause=new AbortController(),events=[];
  const start=site.hits.length;
  for await(const e of collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/dynamic-pages']},{source,data_dir:root,browser_manifest:manifest,pause_signal:pause.signal})){
    events.push(e);if(e.type==='record_committed')pause.abort();
  }
  assert.equal(events.at(-1).type,'run_paused');assert.equal(events.at(-1).data.counts.pending_pages,1);
  const id=events[0].run_id,resumed=[];
  for await(const e of resume(id,{data_dir:root,browser_manifest:manifest}))resumed.push(e);
  assert.equal(resumed.at(-1).data.status,'success',JSON.stringify(resumed));assert.equal(resumed.at(-1).data.counts.records,3);
  assert.equal(resumed.at(-1).data.counts.attempts,3);assert.equal(site.hits.slice(start).filter(p=>p==='/dynamic-pages').length,1);
  const report=await exportRun(id,{data_dir:root,format:'csv'});assert.equal(report.records,3);assert.equal(report.run_status,'success');
});
