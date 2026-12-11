import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,loadAdapterRegistry} from '../../dist/index.js';
import {adapterManifest,pluginSource,discoveryFixture} from '../plugin-fixture.mjs';
const manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;assert.ok(manifest,'Real browser manifest is required; no skips.');
let site,root,registry;
before(async()=>{site=await discoveryFixture();root=await mkdtemp(join(tmpdir(),'collector-browser-adapters-'));registry=await loadAdapterRegistry(await adapterManifest(join(root,'plugin')));});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
for(const mode of ['browser','stealth','auto'])test(`${mode}: registered adapter parses actual rendered content after core backend selection`,async()=>{
  const source=pluginSource({mode,browser:{wait_selector:'h1'},limits:{min_interval_ms:0,browser_timeout_ms:20000,run_timeout_ms:90000}});
  const events=[];
  for await(const e of collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/dynamic-pages']},{source,data_dir:root,adapter_registry:registry,browser_manifest:manifest}))events.push(e);
  const final=events.at(-1).data;assert.equal(final.status,'success',JSON.stringify(events));assert.equal(final.counts.records,1);
  assert.equal(events.find(e=>e.type==='record_committed').data.payload.title,'Page 1');
  assert.equal(events.findLast(e=>e.type==='attempt_result').data.backend,mode==='stealth'?'camoufox':'chromium');
  if(mode==='auto'){assert.equal(final.counts.attempts,2);assert.equal(events.find(e=>e.type==='attempt_result').data.error.code,'CONTENT_INVALID');}
});
