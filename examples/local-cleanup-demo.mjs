import http from 'node:http';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {collect,exportRun,planCleanup,executeCleanup} from '../dist/index.js';
// Always create isolated fixture data; never clean a caller's existing directory.
const data_dir=await mkdtemp(join(tmpdir(),'collector-cleanup-demo-'));
const server=http.createServer((req,res)=>{res.setHeader('content-type',req.url==='/robots.txt'?'text/plain':'text/html');res.end(req.url==='/robots.txt'?'User-agent: *\nAllow: /':'<h1>Local retention example</h1>');});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
try{
 const source={schema_version:'4',source_id:'cleanup-demo',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],retention:{retain_days:7,source_max_days:0},extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']},limits:{min_interval_ms:0}};
 let summary;for await(const e of collect({schema_version:'4',source_id:source.source_id,seed_urls:[`http://127.0.0.1:${server.address().port}/ok`]},{source,data_dir}))if(e.type==='run_finished')summary=e.data;
 assert.equal(summary.status,'success');const run_id=summary.run_id;
 const exported=await exportRun(run_id,{data_dir,format:'json'});
 await mkdir(join(data_dir,'sessions'));await writeFile(join(data_dir,'sessions','fixture-only.txt'),'preserve-session');await writeFile(join(data_dir,'notes.txt'),'preserve-note');
 const preview=await planCleanup({data_dir,run_ids:[run_id]});assert.equal(preview.totals.candidates,1);
 const result=await executeCleanup({data_dir,run_ids:[run_id]});assert.equal(result.status,'completed');assert.equal(result.totals.deleted_runs,1);
 await assert.rejects(()=>lstat(join(data_dir,'runs',run_id)),{code:'ENOENT'});await assert.rejects(()=>lstat(join(data_dir,exported.path)),{code:'ENOENT'});
 const receipt=JSON.parse(await readFile(join(data_dir,'cleanup',run_id,'receipt.json'),'utf8'));assert.equal(receipt.state,'completed');assert.deepEqual(receipt.items,[]);
 assert.equal(await readFile(join(data_dir,'sessions','fixture-only.txt'),'utf8'),'preserve-session');assert.equal(await readFile(join(data_dir,'notes.txt'),'utf8'),'preserve-note');
 const repeated=await executeCleanup({data_dir,run_ids:[run_id]});assert.equal(repeated.totals.deleted_runs,0);
 process.stdout.write(JSON.stringify({status:'PASS',run_id,preview,result,receipt,checks:['real-local-HTTP','source-maximum-expires-fresh-export','run-and-export-removed','receipt-completed','session-and-note-preserved','idempotent-repeat']})+'\n');
 process.stderr.write(`Isolated fixture data: ${data_dir}\n`);
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
