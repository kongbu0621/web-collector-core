import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { collect, exportRun, planCleanup, resume } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

async function setup(t,pause=false){
  const site=await fixture(), data_dir=await mkdtemp(join(tmpdir(),'collector-consistency-'));
  t.after(async()=>{await site.close();await rm(data_dir,{recursive:true,force:true});});
  const config=source({respect_robots_txt:false});
  // This fixture exercises journal corruption. A slow local response can
  // finish a failed run with zero records, leaving nothing to corrupt.
  config.limits.http_timeout_ms=5000;
  const request={schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']};
  const events=await Array.fromAsync(collect(request,{data_dir,source:config,pause_signal:pause?AbortSignal.abort():undefined}));
  const id=events[0].run_id, folder=join(data_dir,'runs',id);
  assert.equal(events.at(-1).type,pause?'run_paused':'run_finished');
  if(!pause){
    const {status,counts}=events.at(-1).data;
    assert.equal(status,'success');
    assert.equal(counts.records,1);
    assert.equal(events.filter(event=>event.type==='record_committed').length,1);
  }
  const edit=sql=>{
    const db=new DatabaseSync(join(folder,'run.sqlite'));
    try{
      db.exec(sql);
      return db.prepare('SELECT changes() AS affected').get().affected;
    }finally{db.close();}
  };
  return {site,data_dir,id,folder,events,config,edit};
}

const faults={
  'missing queued seed':'DELETE FROM jobs',
  'mismatched request key':"UPDATE jobs SET url=url||'?changed=1'",
  'changed seed position':'UPDATE jobs SET position=1',
  'SQLite and JSON sequence mismatch':'UPDATE events SET seq=17 WHERE seq=2',
  'missing pause event':'DELETE FROM events WHERE seq=2',
  'inconsistent pause deadline':"UPDATE meta SET value='0' WHERE key='not_before'; UPDATE events SET json=json_set(json,'$.data.not_before','2030-01-01T00:00:00.000Z') WHERE seq=2"
};
for(const [name,sql] of Object.entries(faults))test('resume rejects '+name+' before any new request',async t=>{
  const {site,data_dir,id,folder,edit}=await setup(t,true);
  const path=join(folder,'events.jsonl'), before=await readFile(path);
  edit(sql);
  await assert.rejects(Array.fromAsync(resume(id,{data_dir})),{code:'STORAGE_ERROR'});
  assert.deepEqual(site.hits,[]);
  assert.deepEqual(await readFile(path),before);
});

test('a committed terminal event cannot be resumed after lifecycle metadata is rewound',async t=>{
  const {data_dir,id,edit}=await setup(t);
  edit(`UPDATE meta SET value='{"lifecycle_state":"running","status":null,"stop_reason":"running","coverage":"unknown","resumable":true,"finished_at":null}' WHERE key='lifecycle'`);
  await assert.rejects(Array.fromAsync(resume(id,{data_dir})),{code:'STORAGE_ERROR'});
});

const badRecords={
  'missing committed row':'DELETE FROM records',
  'wrong record source':"UPDATE records SET json=json_set(json,'$.source_id','other')",
  'mismatched record key':"UPDATE records SET record_key=lower(hex(randomblob(32)))",
  'mismatched content hash column':"UPDATE records SET content_hash=lower(hex(randomblob(32)))"
};
for(const [name,sql] of Object.entries(badRecords))test('export refuses '+name+' without publishing a file',async t=>{
  const {data_dir,id,edit}=await setup(t);
  assert.equal(edit(sql),1,'The fixture must corrupt exactly one stored record');
  await assert.rejects(exportRun(id,{data_dir,format:'json'}),{code:'STORAGE_ERROR'});
  const files=await readdir(join(data_dir,'exports',id)).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  assert.deepEqual(files,[]);
});

test('cleanup leaves a terminal journal with inconsistent request identity in place',async t=>{
  const {data_dir,id,edit}=await setup(t);
  edit("UPDATE jobs SET url=url||'?changed=1'");
  const preview=await planCleanup({data_dir,run_ids:[id],retain_days:0});
  assert.equal(preview.entries.find(entry=>entry.run_id===id).reason,'invalid_journal');
});

const mutations={
  'unexpected source':rows=>{rows[0].data.source_id='other';},
  'unrelated record':rows=>{rows.find(e=>e.type==='record_committed').data.source_id='other';},
  'dropped record':rows=>{rows.splice(rows.findIndex(e=>e.type==='record_committed'),1);},
  'duplicate start':rows=>{rows.splice(1,0,structuredClone(rows[0]));},
  'unknown event':rows=>{rows[1].type='unrecognized';},
  'fractional record count':rows=>{rows.at(-1).data.counts.records=1.25;}
};
for(const [name,change] of Object.entries(mutations)) test('Python rejects exit 0 with '+name, async t=>{
  const {events,config,data_dir}=await setup(t);
  const cli=join(data_dir,'fake.mjs'), input=join(data_dir,'source.json');
  const script=fileURLToPath(new URL('../examples/python-consumer.py',import.meta.url));
  await writeFile(input,JSON.stringify(config));
  const invoke=async rows=>{
    rows.forEach((e,i)=>{e.seq=i+1;});rows.at(-1).data.seq=rows.length;
    await writeFile(cli,'for(const event of '+JSON.stringify(rows)+')console.log(JSON.stringify(event));');
    const child=spawnSync(process.platform==='win32'?'python':'python3',[script,'--data-dir',data_dir,'--source',input,'--cli',cli],{encoding:'utf8',timeout:10000});
    assert.ifError(child.error);
    return child;
  };
  assert.equal((await invoke(events)).status,0);
  const rows=structuredClone(events);
  change(rows);
  const child=await invoke(rows);
  assert.notEqual(child.status,0);
  if(name==='unrelated record'||name==='unexpected source')assert.equal(child.stdout,'');
});
