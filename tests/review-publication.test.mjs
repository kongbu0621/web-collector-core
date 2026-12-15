import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp, rm, readFile, writeFile, rename, lstat, link, symlink, readdir, unlink, utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {collect, resume, readRun, exportRun, planCleanup, executeCleanup} from '../dist/index.js';
import {writeAtomicFile, probeWritableFile} from '../dist/storage/file-resources.js';
import {source, fixture} from './fixture.mjs';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'collector-publication-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  return root;
}
function intercept(t, name, replace) {
  const old = fs.promises[name];
  fs.promises[name] = replace(old);
  syncBuiltinESMExports();
  const restore = () => { fs.promises[name] = old; syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}
async function moveAside(path) {
  await rename(path, path + '.saved');
  await writeFile(path, 'unrelated', {flag:'wx'});
}
const storage = {code:'STORAGE_ERROR'};

for (const stage of ['success','write failure','close']) test('atomic write keeps a replaced temporary path on ' + stage, async t => {
  const root = await directory(t), temp = join(root, 'output.tmp'), final = join(root, 'output');
  await writeFile(final, 'previous');
  if (stage === 'close') intercept(t, 'open', open => async (...args) => {
    const file = await open(...args);
    if (args[0] === temp) {
      const close = file.close.bind(file);
      file.close = async () => { await close(); await moveAside(temp); };
    }
    return file;
  });
  await assert.rejects(writeAtomicFile(temp, final, async file => {
    await file.writeFile('ours');
    if (stage !== 'close') await moveAside(temp);
    if (stage === 'write failure') throw new Error('write aborted');
  }), storage);
  assert.equal(await readFile(final, 'utf8'), 'previous');
  assert.equal(await readFile(temp, 'utf8'), 'unrelated');
  assert.equal(await readFile(temp + '.saved', 'utf8'), 'ours');
});

test('write probe does not unlink a substituted name during teardown', async t => {
  const path = join(await directory(t), 'probe');
  intercept(t, 'open', open => async (...args) => {
    const file = await open(...args);
    if (args[0] === path) {
      const close = file.close.bind(file);
      file.close = async () => { await close(); await moveAside(path); };
    }
    return file;
  });
  await assert.rejects(probeWritableFile(path), storage);
  assert.equal(await readFile(path, 'utf8'), 'unrelated');
});

for (const stage of ['created','replaced','modified','hardlinked','symlinked','removed']) {
  test('atomic write preserves a destination that was ' + stage, async t => {
    const root = await directory(t), temp = join(root, 'output.tmp'), final = join(root, 'output');
    const other = join(root,'other');
    if (stage === 'symlinked' && process.platform === 'win32') return t.skip('POSIX symlink');
    if (stage !== 'created') await writeFile(final, 'previous');
    if (stage === 'hardlinked') await link(final,other);
    if (stage === 'symlinked') { await rename(final,other); await symlink(other,final); }
    await assert.rejects(writeAtomicFile(temp, final, async file => {
      await file.writeFile('ours');
      if (stage === 'created' || stage === 'modified') await writeFile(final, 'unrelated');
      if (stage === 'replaced') await moveAside(final);
      if (stage === 'removed') await unlink(final);
    }), storage);
    if (stage === 'removed') await assert.rejects(lstat(final), {code:'ENOENT'});
    else assert.equal(await readFile(final,'utf8'), ['hardlinked','symlinked'].includes(stage) ? 'previous' : 'unrelated');
    if (stage === 'hardlinked') assert.equal((await lstat(final)).nlink,2);
    if (stage === 'symlinked') assert.equal((await lstat(final)).isSymbolicLink(),true);
    await assert.rejects(lstat(temp), {code:'ENOENT'});
  });
}

test('atomic write refuses an extra hard link to the temporary file', async t => {
  const root = await directory(t), temp = join(root, 'output.tmp'), final = join(root, 'output');
  await assert.rejects(writeAtomicFile(temp,final,async file => {
    await file.writeFile('ours');
    await link(temp, temp + '.alias');
  }), storage);
  assert.equal(await readFile(temp + '.alias','utf8'),'ours');
  await assert.rejects(lstat(final), {code:'ENOENT'});
});

async function run(t, paused=false) {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const events = await Array.fromAsync(collect(
    {schema_version:'4',source_id:'fixture',seed_urls:[site.base+'/ok']},
    {data_dir,source:source({respect_robots_txt:false}),...(paused?{pause_signal:AbortSignal.abort()}:{})}
  ));
  assert.equal(events.at(-1).type,paused?'run_paused':'run_finished');
  const id = events[0].run_id;
  return {data_dir, id, dir:join(data_dir,'runs',id), exportDir:join(data_dir,'exports',id)};
}

test('resume refuses to update a shared SQLite recovery journal', async t => {
  const {id,dir,data_dir} = await run(t,true);
  const journal = join(dir,'run.sqlite'), saved = join(data_dir,'other.sqlite');
  await link(journal,saved);
  const before = await readFile(saved);
  await assert.rejects(Array.fromAsync(resume(id,{data_dir})), storage);
  assert.deepEqual(await readFile(saved),before);
  await unlink(saved);
  assert.equal((await Array.fromAsync(resume(id,{data_dir}))).at(-1).data.status,'success');
});

for (const stage of ['short write','same length write','sync','close','first directory sync','last directory sync','third link']) {
  test('export rejects a changed file at ' + stage, async t => {
    const {id,data_dir,exportDir} = await run(t);
    const alias = join(data_dir,'extra');
    let changed = false, syncs = 0;
    const corrupt = async path => {
      const buffer = await readFile(path);
      buffer[0] ^= 1;
      await writeFile(path,buffer);
      changed = true;
    };
    const restore = intercept(t,'open',open=>async (...args)=>{
      const file = await open(...args), path = String(args[0]);
      if (args[1] === 'wx+' && path.startsWith(exportDir) && path.endsWith('.tmp')) {
        const write = file.writeFile.bind(file), sync = file.sync.bind(file), close = file.close.bind(file);
        if (stage.endsWith('write')) file.writeFile = async bytes => {
          if (changed) return write(bytes);
          const copy = Buffer.from(bytes);
          copy[0] ^= 1; changed = true;
          return write(stage === 'short write' ? copy.subarray(1) : copy);
        };
        if (stage === 'sync') file.sync = async () => { await sync(); await corrupt(path); };
        if (stage === 'close') file.close = async () => { await close(); await delay(5); await corrupt(path); };
      }
      if (path === exportDir) {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          await sync(); syncs++;
          const name = (await readdir(path)).find(name=>name.endsWith('.json'));
          if (!name) return;
          if (stage === 'third link' && syncs===1) { await link(join(path,name),alias); changed=true; }
          if (stage === (syncs===1?'first':'last')+' directory sync') { await delay(5); await corrupt(join(path,name)); }
        };
      }
      return file;
    });
    await assert.rejects(exportRun(id,{data_dir,format:'json'}),storage);
    assert.ok(changed);
    assert.deepEqual(await readdir(exportDir),[]);
    if (stage === 'third link') assert.equal(JSON.parse(await readFile(alias,'utf8')).length,1);
    restore();
    const again = await exportRun(id,{data_dir,format:'json'});
    assert.equal(again.sha256,createHash('sha256').update(await readFile(join(data_dir,again.path))).digest('hex'));
  });
}

async function pending(t) {
  if (process.platform !== 'linux') return;
  const row = await run(t), {data_dir,id,dir} = row;
  const when = new Date('2026-01-01T00:00:00.000Z');
  await utimes(join(dir,'records.jsonl'),when,when);
  let stopped = false;
  const restore = intercept(t,'unlink',remove=>async path=>{
    if (String(path).includes(join(data_dir,'cleanup',id,'run'))) {
      stopped=true;
      throw new Error('simulate first unlink failure');
    }
    return remove(path);
  });
  const options = {data_dir,retain_days:0,run_ids:[id]};
  const result = await executeCleanup(options);
  restore();
  assert.equal(stopped,true);
  assert.equal(result.totals.pending,1);
  return {...row,options,when,staged:join(data_dir,'cleanup',id,'run')};
}

test('resumed deletion preserves a rewritten file with restored size and mtime', async t => {
  if (process.platform !== 'linux') return t.skip('Linux cleanup');
  const {options,when,staged} = await pending(t);
  const path = join(staged,'records.jsonl');
  const original = await lstat(path,{bigint:true}), bytes = await readFile(path);
  await delay(10);
  bytes[0] ^= 1;
  await writeFile(path,bytes);
  await utimes(path,when,when);
  const now = await lstat(path,{bigint:true});
  assert.equal(now.mtimeNs,original.mtimeNs);
  assert.notEqual(now.ctimeNs,original.ctimeNs);
  const again = await executeCleanup(options);
  assert.equal(again.totals.deleted_runs,0);
  assert.equal(again.totals.pending,1);
  assert.deepEqual(await readFile(path),bytes);
});

test('selecting a different run excludes unrelated receipt inventories from the scan limit', async t => {
  if (process.platform !== 'linux') return t.skip('Linux cleanup');
  const {id,data_dir,staged} = await pending(t);
  const second = await run(t);
  await rename(second.dir,join(data_dir,'runs',second.id));
  const selected = {data_dir,retain_days:0,run_ids:[second.id]};
  const plan = await planCleanup(selected);
  const unrelated = plan.entries.find(e=>e.run_id===id);
  const contents = await readdir(join(data_dir,'runs',second.id), {recursive:true});
  // Root entries, one run ID, one receipt ID, and the selected run's descendants.
  const limited = {...selected,max_entries:(await readdir(data_dir)).length+2+contents.length};
  const preview = await planCleanup(limited);
  assert.equal(preview.scan_complete,true);
  assert.equal(unrelated.reason,'not_selected');
  assert.equal(preview.totals.candidates,1);
  assert.equal((await executeCleanup(limited)).totals.deleted_runs,1);
  assert.equal((await lstat(staged)).isDirectory(),true);
  assert.equal((await executeCleanup({data_dir,run_ids:[id]})).totals.deleted_runs,1);
});

test('an unknown run and matching exports count as one protected group', async t => {
  const data_dir = await directory(t);
  for (const name of ['runs','exports']) await fs.promises.mkdir(join(data_dir,name,'personal'),{recursive:true});
  const result = await planCleanup({data_dir});
  assert.equal(result.totals.protected,1);
  assert.deepEqual(result.entries[0].paths,['runs/personal','exports/personal']);
  assert.equal(result.entries[0].reason,'unknown_entry');
});
