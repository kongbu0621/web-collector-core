// Explicit opt-in integration test against the site's advertised scraping playground.
import { collect, versions } from '../dist/index.js';
import { parseArgs } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
const {values}=parseArgs({options:{'browser-manifest':{type:'string'},'data-dir':{type:'string'},'report':{type:'string'}}});
if(!values['browser-manifest'] || !isAbsolute(values['data-dir']??'') || !isAbsolute(values.report??'')) throw new Error('Provide --browser-manifest FILE --data-dir ABS --report ABS.');
const startedAt=new Date().toISOString();
const samples=[];
const targets=[{kind:'static',path:'/',selector:'h1',modes:['http'],repeats:1},{kind:'dynamic',path:'/javascript-rendering',selector:'.product-name',modes:['browser','stealth'],repeats:1},{kind:'antibot',path:'/antibot-challenge',selector:'h2',modes:['browser','stealth'],repeats:3}];
for(const target of targets)for(let repeat=1;repeat<=target.repeats;repeat++)for(const mode of target.modes){
 const source={schema_version:'2',source_id:'scrapingcourse-validation',allowed_hosts:['www.scrapingcourse.com','scrapingcourse.com'],mode,
  resource_hosts:target.kind==='antibot'?['challenges.cloudflare.com']:[],
  read_only_post_endpoints:target.kind==='antibot'?[{host:'www.scrapingcourse.com',path_prefix:'/cdn-cgi/challenge-platform/'},{host:'challenges.cloudflare.com',path_prefix:'/cdn-cgi/challenge-platform/'}]:[],
  browser:{wait_selector:target.selector},limits:{min_interval_ms:1500,http_timeout_ms:10000,browser_timeout_ms:45000,run_timeout_ms:60000,challenge_wait_ms:15000},
  extraction:{adapter:'html',item_selector:target.selector,fields:{text:{selector:':scope'}},required_fields:['text']}};
 const start=Date.now(),events=[];
 try{for await(const event of collect({schema_version:'2',source_id:source.source_id,seed_urls:['https://www.scrapingcourse.com'+target.path]},{source,data_dir:values['data-dir'],browser_manifest:values['browser-manifest']}))events.push(event);
  const records=events.filter(e=>e.type==='record_committed').map(e=>e.data.payload.text);
  const verified=events.at(-1)?.data.status==='success' && records.length>0 && (target.kind!=='antibot'||records.some(t=>/bypassed.*antibot challenge/i.test(t)));
  samples.push({kind:target.kind,mode,repeat,started_at:new Date(start).toISOString(),duration_ms:Date.now()-start,valid_content:verified,records:records.length,
   attempts:events.filter(e=>e.type==='attempt_result').map(e=>e.data),pages:events.filter(e=>e.type==='page_result').map(e=>e.data),summary:events.at(-1)?.data});
 }catch(e){samples.push({kind:target.kind,mode,repeat,duration_ms:Date.now()-start,valid_content:false,error:e.code??'UNKNOWN'});}
 process.stderr.write(`${target.kind} ${mode} ${repeat}: ${samples.at(-1).valid_content?'valid content':'not passed'}\n`);
}
const aggregate = [];
for (const target of targets) for (const mode of target.modes) {
  const rows = samples.filter(s => s.kind === target.kind && s.mode === mode);
  const classified = code => rows.filter(s => s.pages?.some(p => p.error?.code === code)).length;
  aggregate.push({ kind:target.kind, mode, trials:rows.length, valid:rows.filter(s => s.valid_content).length,
    partial:rows.filter(s => s.summary?.status === 'partial').length, blocked:classified('BLOCKED'),
    human_required:classified('HUMAN_REQUIRED'), network_error:classified('NETWORK_ERROR'),
    elapsed_ms:rows.reduce((n,s) => n + s.duration_ms,0) });
}
await writeFile(values.report,JSON.stringify({date:startedAt.slice(0,10),started_at:startedAt,finished_at:new Date().toISOString(),platform:process.platform,architecture:process.arch,permission_source:'https://www.scrapingcourse.com/',robots_respected:true,versions:versions(),aggregate,samples,
 acceptance:samples.every(s=>s.valid_content)?'PASS':'NOT_PASSED',note:'A failed transport or preflight is not evidence of browser anti-bot effectiveness. No cloud service or proxy fallback was used.'},null,2)+'\n',{flag:'wx',mode:0o600});
if (!samples.every(s => s.valid_content)) process.exitCode = 1;
