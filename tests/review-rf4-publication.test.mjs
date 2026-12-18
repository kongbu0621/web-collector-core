import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { collect, readRun, resume, validateConfig } from '../dist/index.js';
import { writeReceipt } from '../dist/storage/cleanup-files.js';
import { writeAtomicFile } from '../dist/storage/file-resources.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { source } from './fixture.mjs';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'rf4-publication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Finish the real lookup, then change a path before its result reaches the
// publisher. A second lookup in cleanup must not fire the same fault again.
async function duringFinalStat(matches, change, action) {
  const original = fs.promises.lstat;
  let temporary;
  fs.promises.lstat = async (path, ...options) => {
    const stat = await original(path, ...options);
    if (!temporary && matches(path)) {
      temporary = path;
      await change(path);
    }
    return stat;
  };
  syncBuiltinESMExports();
  try { await action(); }
  finally { fs.promises.lstat = original; syncBuiltinESMExports(); }
  assert.ok(temporary);
  return temporary;
}

const missing = path => assert.rejects(readFile(path), { code: 'ENOENT' });
const storage = { code: 'STORAGE_ERROR' };

for (const change of ['appear', 'rewrite', 'replace', 'remove', 'temporary', 'read only']) {
  test('RF4 publication final stat / ' + change, async t => {
    const root = await directory(t), file = join(root, 'out'), temp = file + '.tmp';
    if (change !== 'appear') await writeFile(file, 'original');
    const publish = () => writeAtomicFile(temp, file, writer => writer.writeFile('result'));
    await duringFinalStat(path => path === temp, async () => {
      if (change === 'temporary') return writeFile(temp, 'changed temporary');
      if (change === 'read only') return readFile(file);
      if (change === 'replace' || change === 'remove') await rename(file, file + '.saved');
      if (change !== 'remove') await writeFile(file, change === 'replace' ? 'original' : 'independent update');
    }, () => change === 'read only' ? publish() : assert.rejects(publish(), storage));
    if (change === 'remove') await missing(file);
    else {
      const expected = { temporary: 'original', replace: 'original', 'read only': 'result' };
      assert.equal(await readFile(file, 'utf8'), expected[change] ?? 'independent update');
    }
    if (change === 'temporary') assert.equal(await readFile(temp, 'utf8'), 'changed temporary');
    else await missing(temp);
  });
}

const outputs = ['records.jsonl', 'events.jsonl', 'state.json'];
for (const output of outputs) for (const changed of [...outputs, 'writer.sqlite', 'run.sqlite']) {
  test('RF4 resume final stat / ' + output + ' / ' + changed, async t => {
    const options = { data_dir: await directory(t), pause_signal: AbortSignal.abort() };
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:9/unused'] };
    const events = await Array.fromAsync(collect(request, { ...options, source: source() }));
    assert.equal(events.at(-1).type, 'run_paused');
    const id = events[0].run_id, folder = join(options.data_dir, 'runs', id);
    const target = join(folder, output), other = join(folder, changed);
    if (output !== 'state.json') await writeFile(target, 'incomplete');
    const previous = await readFile(target, 'utf8'), moved = changed.endsWith('.sqlite');
    const seen = [];
    const temp = await duringFinalStat(path => path.startsWith(target + '.') && path.endsWith('.tmp'),
      () => moved ? rename(other, other + '.saved') : writeFile(other, 'independent update'),
      () => assert.rejects(Array.fromAsync(resume(id, options), event => seen.push(event.type)), storage));
    await missing(temp);
    assert.equal(await readFile(target, 'utf8'), other === target ? 'independent update' : previous);
    if (moved) {
      await missing(other);
      await rename(other + '.saved', other);
    } else assert.equal(await readFile(other, 'utf8'), 'independent update');
    assert.deepEqual(seen, output === 'state.json' ? ['run_resumed'] : []);
    assert.equal((await readRun(id, options)).lifecycle_state, output === 'state.json' ? 'running' : 'paused');
    const retry = await Array.fromAsync(resume(id, options));
    assert.equal(retry.at(-1).type, 'run_paused');
    const lines = (await readFile(join(folder, 'events.jsonl'), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(e => e.seq), lines.map((_, i) => i + 1));
    assert.deepEqual(lines.slice(-retry.length), retry);
    assert.equal(await readFile(join(folder, 'records.jsonl'), 'utf8'), '');
  });
}

test('RF4 initial cleanup receipt appears during final stat', async t => {
  const root = await directory(t), id = randomUUID(), folder = join(root, 'cleanup', id);
  await mkdir(folder, { recursive: true });
  const file = join(folder, 'receipt.json');
  const receipt = { schema_version: '1', run_id: id, operation_id: randomUUID(), state: 'completed',
    created_at: new Date().toISOString(), finished_at: new Date().toISOString(), source_id: 'fixture',
    snapshot_seq: 1, files: 0, bytes: 0, items: [] };
  const temp = await duringFinalStat(path => path.startsWith(join(folder, 'receipt-')) && path.endsWith('.tmp'),
    () => writeFile(file, 'independent receipt'), () => assert.rejects(writeReceipt(root, receipt), storage));
  await missing(temp);
  assert.equal(await readFile(file, 'utf8'), 'independent receipt');
});

test('RF4 state publication stops when the session writer moves during final stat', async t => {
  const root = await directory(t), config = validateConfig(source({ session_ref: 'saved' }));
  const folder = join(root, 'sessions', 'fixture', 'impit', 'saved');
  const lock = join(folder, 'writer.sqlite'), file = join(folder, 'state.json');
  const session = new SessionStore();
  await session.open(root, config, 'impit', 'fixture');
  try {
    await session.save();
    const previous = await readFile(file);
    session.state = { marker: 'new' };
    const temp = await duringFinalStat(path => dirname(path) === folder && path.endsWith('.tmp'),
      () => rename(lock, lock + '.saved'), () => assert.rejects(session.save(), storage));
    await missing(temp);
    assert.deepEqual(await readFile(file), previous);
    await rename(lock + '.saved', lock);
    await session.save();
    assert.equal(JSON.parse(await readFile(file, 'utf8')).state.marker, 'new');
  } finally { await session.close(); }
});
