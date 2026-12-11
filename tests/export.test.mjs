import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,readdir,symlink,stat,rename,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {collect,resume,exportRun,readRun,exportSchema,CollectorError} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {discoveryFixture,discoverySource,jsonExtraction} from './discovery-fixture.mjs';
let root,site,id,sourceRecords;
before(async()=>{
  root=await mkdtemp(join(tmpdir(),'collector-export-'));site=await discoveryFixture();
  const source=discoverySource({extraction:{...jsonExtraction,fields:{id:['id'],text:['text'],zero:['zero'],missing:['missing'],nested:['nested']}}});
  const events=[];for await(const event of collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/export-data']},{source,data_dir:root}))events.push(event);
  assert.equal(events.at(-1).data.status,'success');id=events[0].run_id;sourceRecords=events.filter(e=>e.type==='record_committed').map(e=>e.data);
});
after(async()=>{await site.close();await rm(root,{recursive:true,force:true});});
async function verify(report){exportSchema.parse(report);const bytes=await readFile(join(root,report.path));assert.equal(report.bytes,bytes.length);assert.equal(report.sha256,createHash('sha256').update(bytes).digest('hex'));assert.equal((await stat(join(root,report.path))).mode&0o777,0o600);return bytes.toString('utf8');}
test('JSONL and streamed JSON preserve every committed field and hash without changing run state',async()=>{
  const before=await readRun(id,{data_dir:root});
  for(const format of ['jsonl','json']){
    const report=await exportRun(id,{data_dir:root,format}),text=await verify(report);
    const records=format==='json'?JSON.parse(text):text.trim().split('\n').map(JSON.parse);
    assert.deepEqual(records,sourceRecords);assert.equal(report.records,2);assert.equal(report.snapshot_seq,before.seq);assert.equal(report.run_status,'success');
  }
  assert.deepEqual(await readRun(id,{data_dir:root}),before);
});
test('CSV quotes separators/newlines, escapes formula-leading metadata and keeps a lossless record_json column',async()=>{
  const report=await exportRun(id,{data_dir:root,format:'csv'});await verify(report);assert.equal(report.csv_formula_escaped,true);
  const output=await promisify(execFile)('python3',['-c','import csv,json,sys;print(json.dumps(list(csv.DictReader(open(sys.argv[1],newline="",encoding="utf-8"))),ensure_ascii=False))',join(root,report.path)],{encoding:'utf8'});
  const rows=JSON.parse(output.stdout);assert.equal(rows.length,2);assert.ok(rows.every(r=>r.source_record_id.startsWith("'")));
  assert.deepEqual(rows.map(r=>JSON.parse(r.record_json)),sourceRecords);assert.equal(JSON.parse(rows[0].record_json).payload.zero,0);assert.equal(JSON.parse(rows[0].record_json).payload.missing,null);
});
test('repeated export creates separate files with the same immutable content',async()=>{
  const a=await exportRun(id,{data_dir:root,format:'json'}),b=await exportRun(id,{data_dir:root,format:'json'});
  assert.notEqual(a.path,b.path);assert.equal(a.sha256,b.sha256);assert.equal(await verify(a),await verify(b));
});
test('export byte cap and cancellation never leave a published partial file',async()=>{
  const before=await readdir(join(root,'exports',id));
  await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json',max_bytes:1}),{code:'BUDGET_EXCEEDED'});
  const cancel=new AbortController();cancel.abort();await assert.rejects(()=>exportRun(id,{data_dir:root,format:'jsonl',signal:cancel.signal}),{code:'CANCELLED'});
  assert.deepEqual(await readdir(join(root,'exports',id)),before);
});
test('an active writer rejects export; a paused run exports committed data and still resumes',async()=>{
  const pause=new AbortController(),events=[];
  for await(const event of collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/pages']},{source:discoverySource({discovery:{next_selector:'.next'}}),data_dir:root,pause_signal:pause.signal})){
    events.push(event);
    if(event.type==='record_committed'){
      await assert.rejects(()=>exportRun(event.run_id,{data_dir:root,format:'json'}),{code:'RESUME_INCOMPATIBLE'});pause.abort();
    }
  }
  const runId=events[0].run_id,report=await exportRun(runId,{data_dir:root,format:'json'});
  assert.equal(report.run_state,'paused');assert.equal(report.run_status,null);assert.equal(report.records,1);await verify(report);
  const resumed=[];for await(const e of resume(runId,{data_dir:root}))resumed.push(e);assert.equal(resumed.at(-1).data.status,'success');assert.equal(resumed.at(-1).data.counts.records,3);
});
test('export reads SQLite even if derived JSONL is damaged; corrupt committed payload fails hash validation',async()=>{
  const events=[];for await(const e of collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/pages']},{source:discoverySource(),data_dir:root}))events.push(e);
  const runId=events[0].run_id,summary=events.at(-1).data;await writeFile(join(root,summary.output.records),'not-json\n');
  const good=await exportRun(runId,{data_dir:root,format:'json'});assert.equal(JSON.parse(await verify(good)).length,1);
  const db=new DatabaseSync(join(root,'runs',runId,'run.sqlite'));const row=db.prepare('SELECT id,json FROM records LIMIT 1').get();const record=JSON.parse(row.json);record.payload.title='Corrupted';db.prepare('UPDATE records SET json=? WHERE id=?').run(JSON.stringify(record),row.id);db.close();
  const before=await readdir(join(root,'exports',runId));await assert.rejects(()=>exportRun(runId,{data_dir:root,format:'json'}),{code:'STORAGE_ERROR'});assert.deepEqual(await readdir(join(root,'exports',runId)),before);
});
test('empty committed result exports valid empty JSON, empty JSONL, and CSV headers',async()=>{
  const events=[];for await(const e of collect({schema_version:'4',source_id:'discovery',seed_urls:[site.base+'/listing']},{source:discoverySource({extraction:{adapter:'html',item_selector:'article',empty_selector:'#listing',fields:{title:{selector:'h1'}},required_fields:['title']}}),data_dir:root}))events.push(e);
  const runId=events[0].run_id;
  assert.deepEqual(JSON.parse(await verify(await exportRun(runId,{data_dir:root,format:'json'}))),[]);
  assert.equal(await verify(await exportRun(runId,{data_dir:root,format:'jsonl'})),'');
  assert.match(await verify(await exportRun(runId,{data_dir:root,format:'csv'})),/record_json"\r\n$/);
});
test('export rejects traversal, unknown formats, invalid caps and symlinked export directories',async()=>{
  await assert.rejects(()=>exportRun('../escape',{data_dir:root,format:'json'}),{code:'CONFIG_INVALID'});
  await assert.rejects(()=>exportRun(id,{data_dir:root,format:'xlsx'}),{code:'CONFIG_INVALID'});
  for(const max_bytes of [0,NaN,Infinity,1.5])await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json',max_bytes}),{code:'CONFIG_INVALID'});
  const other=await mkdtemp(join(tmpdir(),'collector-export-link-'));
  try {await symlink(join(root,'runs'),join(other,'runs'));await assert.rejects(()=>exportRun(id,{data_dir:other,format:'json'}),{code:'STORAGE_ERROR'});}
  finally{await rm(other,{recursive:true,force:true});}
  const outside=await mkdtemp(join(tmpdir(),'collector-export-outside-'));
  for(const target of [join(root,'exports'),join(root,'exports',id)]){
    await rename(target,target+'.saved');await symlink(outside,target);
    try {await assert.rejects(()=>exportRun(id,{data_dir:root,format:'json'}),{code:'STORAGE_ERROR'});assert.deepEqual(await readdir(outside),[]);}
    finally{await unlink(target);await rename(target+'.saved',target);}
  }
  await rm(outside,{recursive:true,force:true});
});
test('CLI export returns a versioned report and the same records without requiring browser files',async()=>{
  const result=await promisify(execFile)(process.execPath,['dist/cli/index.js','export','--run-id',id,'--data-dir',root,'--format','json'],{encoding:'utf8'});
  const report=JSON.parse(result.stdout);assert.deepEqual(JSON.parse(await verify(report)),sourceRecords);assert.equal(result.stderr,'');
});


test('older journal formats are refused explicitly by inspect, export and resume',async()=>{
  const events=[];for await(const e of collect({schema_version:'3',source_id:'discovery',seed_urls:[site.base+'/pages']},{source:discoverySource(),data_dir:root}))events.push(e);
  const runId=events[0].run_id,db=new DatabaseSync(join(root,'runs',runId,'run.sqlite'));
  db.prepare("UPDATE meta SET value='3' WHERE key='format'").run();db.close();
  await assert.rejects(()=>readRun(runId,{data_dir:root}),{code:'RESUME_INCOMPATIBLE'});
  await assert.rejects(()=>exportRun(runId,{data_dir:root,format:'json'}),{code:'RESUME_INCOMPATIBLE'});
  await assert.rejects(async()=>{for await(const _e of resume(runId,{data_dir:root})){}},{code:'RESUME_INCOMPATIBLE'});
});
