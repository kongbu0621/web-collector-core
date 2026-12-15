import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile, link, utimes } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, executeCleanup, exportRun, planCleanup } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const linux = { skip: process.platform !== 'linux' };

async function intercept(name, wrap, task) {
  const original = fs.promises[name];
  fs.promises[name] = wrap(original);
  syncBuiltinESMExports();
  try { return await task(); }
  finally { fs.promises[name] = original; syncBuiltinESMExports(); }
}

async function setup(t, exported = true) {
  const root = await mkdtemp(join(tmpdir(), 'rf2f-writer-')), site = await fixture();
  t.after(async () => { await site.close(); await rm(root, { recursive: true, force: true }); });
  const events = await Array.fromAsync(collect({
    schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'],
  }, { data_dir: root, source: source({ respect_robots_txt: false }) }));
  assert.equal(events.at(-1).data.status, 'success');
  const id = events[0].run_id, options = { data_dir: root, run_ids: [id], retain_days: 0 };
  if (exported) await exportRun(id, { data_dir: root, format: 'json' });
  const original = join(root, 'runs', id), folder = join(root, 'cleanup', id);
  const run = join(folder, 'run'), writer = join(run, 'writer.sqlite'), saved = join(root, 'saved.sqlite');
  const path = join(folder, 'receipt.json');
  const receipt = async () => JSON.parse(await readFile(path, 'utf8'));
  const apply = () => executeCleanup(options);
  return { root, id, original, folder, run, writer, saved, path, receipt, apply, options };
}

function unlocked(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=0'); db.prepare('PRAGMA schema_version').get(); }
  finally { db.close(); }
}

function pending(result) {
  assert.equal(result.status, 'partial');
  assert.equal(result.totals.pending, 1);
  assert.equal(result.totals.deleted_runs, 0);
  assert.equal(result.totals.deleted_files, 0);
}

async function interrupt(row, afterWriter = false) {
  let stopped = false;
  const result = await intercept('unlink', remove => async path => {
    const stop = afterWriter ? path === row.writer : path.startsWith(row.run + sep);
    if (!stop || afterWriter) await remove(path);
    if (stop) { stopped = true; throw new Error('interrupt cleanup'); }
  }, row.apply);
  assert.ok(stopped);
  pending(result);
  assert.equal((await row.receipt()).state, 'deleting');
}

for (const exported of [false, true]) {
  test('RF2f interrupted cleanup needs the listed writer before remaining files, exports=' + exported, linux, async t => {
    const row = await setup(t, exported);
    await interrupt(row);
    await rename(row.writer, row.saved);
    const journal = join(row.run, 'run.sqlite'), before = await readFile(journal);
    const receipt = await readFile(row.path);
    pending(await row.apply());
    assert.deepEqual(await readFile(journal), before);
    assert.deepEqual(await readFile(row.path), receipt);
    if (exported) assert.equal((await readdir(join(row.folder, 'exports'))).length, 1);
    unlocked(row.saved);
    unlocked(join(row.root, 'maintenance.sqlite'));
  });

  test('RF2f interrupted cleanup after the last file needs no new writer, exports=' + exported, linux, async t => {
    const row = await setup(t, exported);
    await interrupt(row, true);
    await assert.rejects(readFile(row.writer), { code: 'ENOENT' });
    assert.equal((await row.apply()).totals.deleted_runs, 1);
    assert.equal((await row.receipt()).state, 'completed');
    assert.deepEqual(await readdir(row.folder), ['receipt.json']);
    assert.equal((await row.apply()).totals.deleted_runs, 0);
  });
}

for (const phase of ['staged', 'deleting', 'first file']) for (const change of ['move', 'replace', 'link', 'touch']) {
  test('RF2f displaced cleanup writer at ' + phase + ' / ' + change, linux, async t => {
    const row = await setup(t);
    let moved = false, later = 0;
    const displace = async () => {
      assert.ok(!moved);
      if (change === 'touch') await utimes(row.writer, 1, 1);
      else if (change === 'link') await link(row.writer, row.saved);
      else {
        await rename(row.writer, row.saved);
        if (change === 'replace') await writeFile(row.writer, 'other');
      }
      moved = true;
    };
    const result = await intercept('rename', move => async (from, to) => {
      await move(from, to);
      if (phase === 'staged' && to === row.run) await displace();
      if (phase === 'deleting' && to === row.path && (await row.receipt()).state === 'deleting') await displace();
    }, () => intercept('unlink', remove => async path => {
      await remove(path);
      if (path.startsWith(row.run + sep) || path.startsWith(join(row.folder, 'exports') + sep)) {
        if (moved) later++;
        else if (phase === 'first file') await displace();
      }
    }, row.apply));
    assert.ok(moved);
    pending(result);
    assert.equal(later, 0);
    assert.equal((await row.receipt()).state, phase === 'staged' ? 'staging' : 'deleting');
    if (phase === 'staged') assert.equal((await readdir(join(row.root, 'exports', row.id))).length, 1);
    if (change === 'replace') assert.equal(await readFile(row.writer, 'utf8'), 'other');
    unlocked(change === 'touch' ? row.writer : row.saved);
    unlocked(join(row.root, 'maintenance.sqlite'));
  });
}

test('RF2f cleanup receipt cannot omit the writer but retain the run database', linux, async t => {
  const row = await setup(t);
  await interrupt(row);
  const receipt = await row.receipt();
  const lock = receipt.items.find(i => i.area === 'run' && i.path === 'writer.sqlite');
  receipt.items = receipt.items.filter(i => i !== lock);
  receipt.files--;
  receipt.bytes -= lock.size;
  await writeFile(row.path, JSON.stringify(receipt));
  await rename(row.writer, row.saved);
  const result = await planCleanup(row.options);
  assert.equal(result.entries.find(e => e.run_id === row.id).reason, 'invalid_cleanup_record');
  assert.equal((await row.apply()).totals.deleted_runs, 0);
  assert.ok((await readFile(join(row.run, 'run.sqlite'))).length);
});

test('RF2f busy staged writer defers deletion and retry completes once', linux, async t => {
  const row = await setup(t);
  await interrupt(row);
  const db = new DatabaseSync(row.writer);
  try {
    db.exec('BEGIN EXCLUSIVE');
    const result = await row.apply();
    pending(result);
    assert.equal(result.entries.find(e => e.run_id === row.id).reason, 'busy');
  } finally { db.close(); }
  assert.equal((await row.apply()).totals.deleted_runs, 1);
  assert.equal((await row.apply()).totals.deleted_runs, 0);
});

for (const stage of ['close', 'close and unlink', 'sync and close', 'sync, close and unlink']) {
  test('RF2f export counts distinct failures once at ' + stage, async t => {
    const row = await setup(t, false);
    const directory = join(row.root, 'exports', row.id);
    let closes = 0, unlinks = 0, temporary;
    const fail = () => { throw new Error('private export fixture'); };
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[0].startsWith(directory + sep) && args[0].endsWith('.tmp')) {
        temporary = args[0];
        const close = file.close.bind(file);
        file.close = async () => { closes++; await close(); fail(); };
        if (stage.includes('sync')) file.sync = async () => fail();
      }
      return file;
    }, () => intercept('unlink', remove => async path => {
      if (path === temporary) {
        unlinks++;
        if (stage.includes('unlink')) fail();
      }
      await remove(path);
    }, () => assert.rejects(exportRun(row.id, { data_dir: row.root, format: 'json' }), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      const failures = error.cause?.errors ?? [error];
      assert.equal(failures.length, 1 + Number(stage.includes('sync')) + Number(stage.includes('unlink')));
      assert.equal(new Set(failures).size, failures.length);
      for (const cause of failures) {
        assert.equal(cause.code, 'STORAGE_ERROR');
        assert.doesNotMatch(cause.message, /private export fixture/);
      }
      return true;
    })));
    assert.equal(closes, 1);
    assert.equal(unlinks, 1);
    assert.deepEqual((await readdir(directory)).map(name => join(directory, name)), stage.includes('unlink') ? [temporary] : []);
    unlocked(join(row.original, 'writer.sqlite'));
    const retry = await exportRun(row.id, { data_dir: row.root, format: 'json' });
    assert.equal(retry.records, 1);
  });
}
