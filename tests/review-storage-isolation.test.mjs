import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, collectMany, executeCleanup, exportRun, planCleanup, pruneLocal, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { inventory } from '../dist/storage/cleanup-files.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { fixture, source } from './fixture.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'collector-isolation-'));
  const site = await fixture(), data_dir = join(root, 'first'), second = join(root, 'second');
  t.after(async () => { await site.close(); await rm(root, { recursive:true, force:true }); });
  await mkdir(data_dir);
  await mkdir(second);
  const request = { schema_version:'4', source_id:'fixture', seed_urls:[site.base + '/set-session'] };
  const config = extra => source({ respect_robots_txt:false, ...extra });
  const run = async extra => {
    const events = await Array.fromAsync(collect(request, {data_dir, source:config(extra)}));
    assert.equal(events.at(-1).data.status, 'success');
    return events[0].run_id;
  };
  return { root, site, data_dir, second, request, config, run };
}

function editJournal(dataDir, runId, work) {
  const db = new DatabaseSync(join(dataDir, 'runs', runId, 'run.sqlite'));
  try { work(db); } finally { db.close(); }
}

test('cleanup rejects unsupported options, ambiguous selectors and sparse arrays before deleting anything', async t => {
  const { data_dir, run } = await setup(t);
  const id = await run();
  for (const extra of [{run_id:id}, {dry_run:true}, {apply:false}, {run_ids:[[id]]},
    {run_ids:new Array(1)}, {max_entries:null}, {run_ids:[id],retention_days:100}]) {
    const args = {data_dir, retain_days:0, ...extra};
    if (process.platform === 'linux') await assert.rejects(executeCleanup(args), {code:'CONFIG_INVALID'});
    await assert.rejects(planCleanup(args), {code:'CONFIG_INVALID'});
    assert.equal((await readRun(id, {data_dir})).status, 'success');
  }
});

test('cleanup preview snapshots the supplied IDs and retention before asynchronous scans', async t => {
  const { data_dir, run } = await setup(t);
  const a = await run(), b = await run();
  const args = {data_dir, run_ids:[a], retain_days:0};
  const preview = planCleanup(args);
  args.run_ids[0] = b;
  args.retain_days = 365;
  const result = await preview;
  assert.equal(result.entries.find(e=>e.run_id===a).decision, 'candidate');
  assert.equal(result.entries.find(e=>e.run_id===b).reason, 'not_selected');
  assert.equal(result.retain_days, 0);
});

test('cleanup applies only the original selection when the caller reuses the options object', async t => {
  if (process.platform !== 'linux') return;
  const { data_dir, run } = await setup(t);
  const a = await run(), b = await run();
  const args = {data_dir, run_ids:[a], retain_days:0};
  const operation = executeCleanup(args);
  args.run_ids.push(b);
  delete args.run_ids;
  const result = await operation;
  assert.equal(result.totals.deleted_runs, 1);
  assert.equal(result.entries.find(e=>e.run_id===a).outcome, 'deleted');
  assert.equal((await readRun(b,{data_dir})).status, 'success');
});

test('export snapshots the original destination and format with its SQLite read', async t => {
  const { data_dir, second, run } = await setup(t);
  const id = await run();
  const options = { data_dir, format:'json' };
  const exporting = exportRun(id, options);
  options.data_dir = second;
  options.format = 'csv';
  const report = await exporting;
  assert.equal(report.format, 'json');
  assert.equal(JSON.parse(await readFile(join(data_dir,report.path),'utf8'))[0].run_id, id);
  assert.deepEqual(await readdir(second), []);
});

for (const redirect of ['options', 'alias']) test('session writes stay with the opened journal after a change to ' + redirect, async t => {
  const { data_dir, second, root, request, config } = await setup(t);
  const alias = join(root, 'active');
  await symlink(data_dir, alias, 'junction');
  const options = { data_dir:alias, source:config({session_ref:'private'}) };
  // Make the change after the journal is committed but before session opening.
  const append = RunStore.prototype.appendEvent;
  t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
    const written = await append.call(this, event, ...args);
    if (event.type === 'run_started') {
      if (redirect==='options') options.data_dir = second;
      else { await unlink(alias); await symlink(second, alias, 'junction'); }
    }
    return written;
  });
  const iterator = collect(request, options);
  const first = (await iterator.next()).value;
  assert.equal(first.type,'run_started');
  const tail = await Array.fromAsync(iterator);
  assert.equal(tail.at(-1).data.status, 'success');
  assert.deepEqual(await readdir(second), []);
  assert.ok((await readFile(join(data_dir,'sessions','fixture','impit','private','state.json'),'utf8')).includes('cookies'));
  assert.equal((await readRun(first.run_id,{data_dir})).status, 'success');
});

for (const kind of ['exports-file', 'malformed-export-id', 'malformed-snapshot-id', 'crawlee-file']) {
  test('cleanup protects an unexpected entry at ' + kind, async t => {
    const { data_dir, run } = await setup(t);
    const id = await run(), folder = join(data_dir,'runs',id);
    let path;
    if (kind === 'crawlee-file') {
      path = join(folder,'crawlee');
      await rm(path, {recursive:true,force:true});
    } else if (kind === 'malformed-snapshot-id') {
      path = join(folder,'records.jsonl.' + '-'.repeat(36) + '.tmp');
    } else {
      await mkdir(join(data_dir, 'exports'));
      path = join(data_dir, 'exports', id);
      if (kind === 'malformed-export-id') {
        await mkdir(path);
        path = join(path,'a'.repeat(36)+'.json');
      }
    }
    await writeFile(path, 'keep');
    const options = {data_dir, run_ids:[id],retain_days:0};
    const preview = await planCleanup(options);
    assert.equal(preview.totals.candidates, 0);
    if (process.platform==='linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
    assert.equal(await readFile(path,'utf8'),'keep');
    assert.equal((await readRun(id,{data_dir})).status,'success');
  });
}

for (const fault of ['missing-end', 'changed-retention', 'different-run', 'missing-sequence']) {
  test('cleanup protects inconsistent journal with ' + fault, async t => {
    const { data_dir, run } = await setup(t);
    const id = await run({retention:{retain_days:30}});
    editJournal(data_dir, id, db => {
      if (fault === 'missing-end') db.exec('DELETE FROM events WHERE seq=(SELECT MAX(seq) FROM events)');
      if (fault === 'changed-retention') db.exec("UPDATE meta SET value=json_set(value,'$.source.retention.retain_days',0) WHERE key='config'");
      if (fault === 'different-run') db.prepare("UPDATE events SET json=json_set(json,'$.run_id',?) WHERE seq=(SELECT MAX(seq) FROM events)").run(crypto.randomUUID());
      if (fault === 'missing-sequence') db.exec('DELETE FROM events WHERE seq=2');
    });
    const options = {data_dir, run_ids:[id], ...(fault === 'changed-retention' ? {} : {retain_days:0})};
    const preview = await planCleanup(options);
    assert.equal(preview.entries.find(e=>e.run_id===id).reason, 'invalid_journal');
    if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs,0);
    assert.ok((await readdir(join(data_dir,'runs'))).includes(id));
  });
}

test('recovery of a newly initialized journal commits its first start exactly once before capture', async t => {
  const { data_dir, request, config, site } = await setup(t);
  const original = RunStore.prototype.appendEvent;
  const injected = t.mock.method(RunStore.prototype, 'appendEvent', async function (event,...rest) {
    if (event.type==='run_started') throw new CollectorError('STORAGE_ERROR', 'fixture','Failed before start commit');
    return original.call(this,event,...rest);
  });
  await assert.rejects(Array.fromAsync(collect(request,{data_dir,source:config({
    evidence:{raw:true,max_files:1,max_bytes:4096,retain_seconds:60},retention:{source_max_days:1}
  })})),{code:'STORAGE_ERROR'});
  injected.mock.restore();
  const [id] = await readdir(join(data_dir, 'runs'));
  assert.equal((await readRun(id,{data_dir})).seq,0);
  assert.equal(site.hits.length,0);
  const events = await Array.fromAsync(resume(id,{data_dir}));
  assert.equal(events[0].type, 'run_started');
  assert.equal(events[0].seq,1);
  assert.equal(events.filter(e=>e.type==='run_started').length,1);
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal(site.hits.length,1);
  assert.deepEqual(JSON.parse((await readFile(join(data_dir,'runs',id,'events.jsonl'),'utf8')).split('\n')[0]),events[0]);
  assert.equal((await planCleanup({data_dir,retain_days:0})).totals.candidates,1);
});

test('a malformed batch job cannot silently drop a per-job option and start other jobs', async t => {
  const { data_dir, request, config, site } = await setup(t);
  const first = {source:config(), request};
  const second = {source:config({source_id:'other'}),request:{...request,source_id:'other'},limits:{max_total_attempts:0}};
  await assert.rejects(Array.fromAsync(collectMany([first,second],{data_dir})),{code:'CONFIG_INVALID'});
  assert.equal(site.hits.length,0);
  assert.deepEqual(await readdir(data_dir),[]);
});

for (const fault of ['empty-log', 'wrong-start-hash']) {
  test('recovery leaves a damaged paused journal and prior outputs alone with ' + fault, async t => {
    const { data_dir, request, config, site } = await setup(t);
    const events = await Array.fromAsync(collect(request,{data_dir,source:config(),pause_signal:AbortSignal.abort()}));
    const id = events[0].run_id;
    assert.equal(events.at(-1).type,'run_paused');
    const path = join(data_dir,'runs',id,'events.jsonl'), saved = await readFile(path);
    editJournal(data_dir,id,db => {
      if (fault==='empty-log') db.exec('DELETE FROM events');
      else db.prepare("UPDATE events SET json=json_set(json,'$.data.config_hash',?) WHERE seq=1").run('a'.repeat(64));
    });
    await assert.rejects(Array.fromAsync(resume(id,{data_dir})),{code:'STORAGE_ERROR'});
    assert.equal(site.hits.length,0);
    assert.deepEqual(await readFile(path),saved);
  });
}

test('a pending cleanup receipt cannot expand the set of owned filenames', async t => {
  const { data_dir, run } = await setup(t);
  const id = await run(), folder = join(data_dir,'cleanup',id), staged = join(folder,'run');
  await mkdir(folder,{recursive:true});
  await rename(join(data_dir,'runs',id),staged);
  const items = await inventory(staged,'run',()=>{},new AbortController().signal);
  const files = items.filter(item=>item.kind==='file');
  const changed = files.find(item=>item.path==='records.jsonl');
  const notes = join(staged,'notes.txt');
  await rename(join(staged,changed.path),notes);
  changed.path = 'notes.txt';
  const receipt = {schema_version:'1',run_id:id,operation_id:crypto.randomUUID(),state:'deleting',
    created_at:new Date().toISOString(),finished_at:null,source_id:'fixture',snapshot_seq:1,
    bytes:files.reduce((sum,item)=>sum+item.size,0),files:files.length,items};
  await writeFile(join(folder,'receipt.json'),JSON.stringify(receipt));
  const options={data_dir,run_ids:[id]};
  const preview=await planCleanup(options);
  if (process.platform==='linux') assert.equal((await executeCleanup(options)).totals.deleted_runs,0);
  assert.equal(preview.entries.find(e=>e.run_id===id).reason,'invalid_cleanup_record');
  assert.equal((await readFile(notes)).length,changed.size);
});

async function expiredSession(t) {
  const { data_dir, run } = await setup(t);
  const target = {source_id:'fixture',backend:'impit',session_ref:'pruning'};
  await run({session_ref:target.session_ref});
  const path = join(data_dir,'sessions',target.source_id,target.backend,target.session_ref,'state.json');
  const state = JSON.parse(await readFile(path,'utf8'));
  state.expires_at = Date.now()-60000;
  await writeFile(path,JSON.stringify(state));
  return {path,state,options:{data_dir,target,apply:true}};
}

test('session prune refuses contradictory SDK options before deleting expired state', async t => {
  const {path,state,options} = await expiredSession(t);
  await assert.rejects(pruneLocal({...options,dry_run:true}),{code:'CONFIG_INVALID'});
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),state);
  assert.equal((await pruneLocal({...options,apply:false})).expired_files,1);
  assert.equal((await pruneLocal(options)).removed,1);
});

test('session prune preserves a renewed file of the same size changed just before unlink', async t => {
  const {path,state,options} = await expiredSession(t);
  const lstat = fs.promises.lstat;
  let calls = 0;
  const hook = t.mock.method(fs.promises,'lstat',async (file,...args) => {
    if (file === path && ++calls === 2) {
      state.expires_at += 120000;
      await writeFile(path,JSON.stringify(state));
      const stamp = new Date(Date.now()-30000);
      await fs.promises.utimes(path,stamp,stamp);
    }
    return lstat(file,...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(pruneLocal(options),{code:'STORAGE_ERROR'}); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(calls,2);
  assert.ok(state.expires_at > Date.now());
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),state);
});
