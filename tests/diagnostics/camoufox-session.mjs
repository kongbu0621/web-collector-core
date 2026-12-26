// Development diagnostic for intermittent navigation aborts, not an acceptance
// test or a retry around failed work. Every iteration starts a new collector.
import assert from 'node:assert/strict';
import {collect,validateConfig} from '../../dist/index.js';
import {browserFiles} from '../../dist/backends/browser-files.js';
import {camoufoxOptions} from '../../dist/backends/browser-launch.js';
import {SessionStore} from '../../dist/storage/session-store.js';
import {trustedFixture} from '../tls/trusted-fixture.mjs';
const iterations=Number(process.argv[2]??12),manifest=process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(Number.isSafeInteger(iterations)&&iterations>=1&&iterations<=1000,'Provide 1–1000 iterations');
assert.ok(manifest,'COLLECTOR_TEST_BROWSER_MANIFEST must point to explicitly installed real browsers');
const site=await trustedFixture();let passed=0,failed=0;
try{
 const source=validateConfig({schema_version:'4',source_id:'restore-probe',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],mode:'stealth',session_ref:'restore-probe',extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']},limits:{min_interval_ms:0,http_timeout_ms:5000,browser_timeout_ms:20000,run_timeout_ms:60000}});
 const files=await browserFiles(manifest,'camoufox');
 const generated=await camoufoxOptions(files,true,new AbortController().signal);
 const session=new SessionStore();await session.open(site.root,source,'camoufox',files.version);
 try{
  session.state.config={...generated.config,certificates:[site.ca]};
  session.state.prefs=generated.options.firefoxUserPrefs;
  session.state.browser_state={cookies:[],origins:[{origin:site.base,localStorage:[{name:'fixture_state',value:'saved'}]}]};
  await session.save();
 }finally{await session.close()}
 for(let iteration=1;iteration<=iterations;iteration++){
  let summary;const pages=[];
  for await(const event of collect({schema_version:'4',source_id:source.source_id,seed_urls:[site.base+'/ok']},{source,data_dir:site.root,browser_manifest:manifest})){
   if(event.type==='page_result')pages.push({status:event.data.page_status,error:event.data.error});if(event.type==='run_finished')summary=event.data;
  }
  const ok=summary?.status==='success';if(ok)passed++;else failed++;
  console.log(JSON.stringify({iteration,status:summary?.status??'missing_summary',pages}));
  if(!ok){process.exitCode=1;break;}
 }
 console.log(JSON.stringify({diagnostic:'camoufox-restored-session-navigation',requested:iterations,passed,failed,status:failed?'FAIL':'PASS',note:'This finite local stress run does not establish universal browser or real-site reliability.'}));
}finally{await site.close()}
