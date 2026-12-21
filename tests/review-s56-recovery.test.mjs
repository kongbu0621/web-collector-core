import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {mkdtemp, readFile, readdir, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {retainEvidence} from '../dist/storage/evidence.js';
import {writeAtomicFile} from '../dist/storage/file-resources.js';
import {fixture, source} from './fixture.mjs';

const {open, rename} = fs.promises;
const stamp = 1700000000;
const failure = code => Object.assign(new Error('private fixture detail'), {code});
const storage = e => e.code === 'STORAGE_ERROR' && !e.message.includes('private fixture detail');
const records = events => events.filter(e => e.type === 'record_committed').map(e => e.data);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 's56-recovery-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}
async function intercept(methods, action) {
  Object.assign(fs.promises, methods);
  syncBuiltinESMExports();
  try { return await action(); }
  finally { Object.assign(fs.promises, {open, rename}); syncBuiltinESMExports(); }
}
async function edit(path, original, replacement) {
  const before = await stat(path, {bigint: true}), text = await readFile(path, 'utf8');
  assert.ok(text.includes(original));
  await writeFile(path, text.replace(original, replacement));
  await utimes(path, stamp, stamp);
  const after = await stat(path, {bigint: true});
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'mode', 'nlink', 'uid', 'gid'])
    assert.equal(before[key], after[key]);
}

// First interrupt page two during a real partial write. A later repair must
// match SQLite before admitting a new request or reporting completion.
for (const name of ['records.jsonl', 'events.jsonl', 'state.json']) {
  for (const fault of ['same metadata', 'read', 'close']) {
    test('A21 recovery after ENOSPC / ' + name + ' / ' + fault, async t => {
      const data_dir = await sandbox(t), site = await fixture();
      t.after(site.close);
      const seed_urls = ['/ok?first', '/ok?second'].map(path => site.base + path);
      const request = {schema_version: '4', source_id: 'fixture', seed_urls};
      const config = source({schema_version: '4', respect_robots_txt: false,
        evidence: {raw: true, max_files: 2, max_bytes: 20000, retain_seconds: 3600},
        limits: {min_interval_ms: 0, max_attempts_per_request: 2, http_timeout_ms: 10000, run_timeout_ms: 60000}});
      let writes = 0;
      const first = [], interrupted = [];
      await intercept({async open(path, ...args) {
        const file = await open(path, ...args);
        if (String(path).endsWith('.raw.tmp') && ++writes === 2) file.writeFile = async bytes => {
          await file.write(bytes.subarray(0, 1));
          throw failure('ENOSPC');
        };
        return file;
      }}, () => assert.rejects(Array.fromAsync(collect(request, {source: config, data_dir}), e => first.push(e)), storage));
      assert.equal(writes, 2);
      assert.deepEqual(records(first).map(r => r.url), seed_urls.slice(0, 1));
      const id = first[0].run_id, folder = join(data_dir, 'runs', id), target = join(folder, name);
      const initial = await readRun(id, {data_dir}), ending = name === 'state.json';
      const artifact = first.find(e => e.type === 'page_result').data.evidence.files[0];
      const original = await readFile(join(data_dir, artifact.path));
      assert.equal(hash(original), artifact.sha256);
      let published = false, injected = false, closes = 0;
      await intercept({
        async open(path, ...args) {
          const file = await open(path, ...args);
          if (String(path).startsWith(target + '.') && path.endsWith('.tmp') && fault === 'same metadata') {
            const write = file.writeFile.bind(file);
            file.writeFile = async data => { await write(data); await file.utimes(stamp, stamp); };
          }
          if (published && path === target && typeof args[0] === 'number' &&
              !(args[0] & (fs.constants.O_RDWR | fs.constants.O_WRONLY))) {
            const close = file.close.bind(file);
            file.close = async () => {
              closes++;
              await close();
              if (fault === 'close') { injected = true; throw failure('EIO'); }
            };
            if (fault === 'read') file.read = async () => { injected = true; throw failure('EIO'); };
          }
          return file;
        },
        async rename(from, to) {
          await rename(from, to);
          if (to !== target) return;
          published = true;
          if (fault !== 'same metadata') return;
          if (ending) await edit(to, '"records":2', '"records":9');
          else await edit(to, '"source_id":"fixture"', '"source_id":"Fixture"');
          injected = true;
        },
      }, () => assert.rejects(Array.fromAsync(resume(id, {data_dir}), e => interrupted.push(e)), storage));
      assert.ok(injected);
      assert.equal(closes, 1);
      assert.ok(interrupted.every(e => e.type !== 'run_finished'));
      const state = await readRun(id, {data_dir});
      assert.ok(state.resumable);
      if (ending) {
        assert.equal(state.counts.records, 2);
        assert.equal(state.counts.pending_pages, 0);
      } else {
        assert.deepEqual(interrupted, []);
        assert.deepEqual(state, initial);
      }
      assert.equal(site.hits.length, ending ? 3 : 2);
      const exported = async () => {
        const report = await exportRun(id, {data_dir, format: 'json'});
        return JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
      };
      assert.deepEqual(await exported(), records([...first, ...interrupted]));
      const retry = await Array.fromAsync(resume(id, {data_dir}));
      const events = [...first, ...interrupted, ...retry];
      const lines = async file => (await readFile(join(folder, file), 'utf8')).trimEnd().split('\n').map(JSON.parse);
      assert.equal(retry.at(-1).data.status, 'success');
      assert.deepEqual(records(events).map(r => r.url), seed_urls);
      assert.deepEqual(await lines('records.jsonl'), records(events));
      assert.deepEqual(await lines('events.jsonl'), events);
      assert.deepEqual(JSON.parse(await readFile(join(folder, 'state.json'), 'utf8')), await readRun(id, {data_dir}));
      assert.deepEqual(await exported(), records(events));
      assert.deepEqual(site.hits.map(h => h.url), ['/ok?first', '/ok?second', '/ok?second']);
      assert.deepEqual(await readFile(join(data_dir, artifact.path)), original);
      const artifacts = events.filter(e => e.type === 'page_result').flatMap(e => e.data.evidence.files);
      assert.equal(artifacts.length, 2);
      for (const file of artifacts) assert.equal(hash(await readFile(join(data_dir, file.path))), file.sha256);
      assert.equal((await readdir(join(folder, 'artifacts'))).length, 2);
    });
  }
}

// A failed directory sync may leave the new file visible. Only a verified
// revision can be used to replace it on the same writer's next attempt.
for (const syncFails of process.platform === 'win32' ? [false] : [false, true]) {
  for (const fault of ['none', 'rewrite', 'early EOF', 'read and close', 'replace on close']) {
    test('A21 publication revision / directory failure=' + syncFails + ' / ' + fault, async t => {
      const dir = await sandbox(t), target = join(dir, 'output'), tmp = target + '.tmp';
      await writeFile(target, 'old');
      const prior = await stat(target, {bigint: true}), revision = {current: prior};
      const parts = ['标题🚀', 'x'.repeat(131077), 'tail'];
      let moved = false, syncError = false, closes = 0;
      const offsets = [];
      await intercept({
        async rename(from, to) {
          await rename(from, to);
          moved = true;
          if (fault === 'rewrite') await edit(target, 'tail', 'peer');
        },
        async open(path, ...args) {
          const file = await open(path, ...args);
          if (path === dir && syncFails) file.sync = async () => { syncError = true; throw failure('EIO'); };
          if (path !== target || !moved) return file;
          const read = file.read.bind(file), close = file.close.bind(file);
          file.read = async (buffer, offset, length, position) => {
            offsets.push(position);
            if (fault === 'early EOF') return {bytesRead: 0};
            if (fault === 'read and close') throw failure('EIO');
            return read(buffer, offset, Math.min(length, 16383), position);
          };
          file.close = async () => {
            closes++;
            await close();
            if (fault === 'read and close') throw failure('EIO');
            if (fault === 'replace on close') {
              await writeFile(target + '.other', 'replaced');
              await rename(target + '.other', target);
            }
          };
          return file;
        },
      }, async () => {
        const pending = writeAtomicFile(tmp, target, async writer => {
          for (const part of parts) await writer.writeFile(part);
          await utimes(tmp, stamp, stamp);
        }, revision);
        if (syncFails || fault !== 'none') await assert.rejects(pending, e => {
          if (fault !== 'none') assert.ok(storage(e));
          if (!syncFails && fault === 'read and close') assert.equal(e.cause.errors.length, 2);
          return true;
        });
        else await pending;
      });
      assert.equal(syncError, syncFails);
      assert.equal(closes, 1);
      const expected = fault === 'replace on close' ? 'replaced' :
        parts.join('').replace('tail', fault === 'rewrite' ? 'peer' : 'tail');
      assert.equal(await readFile(target, 'utf8'), expected);
      const retry = () => writeAtomicFile(tmp, target, writer => writer.writeFile('retry'), revision);
      if (fault === 'none') {
        assert.deepEqual(offsets, Array.from({length: Math.ceil(Buffer.byteLength(expected) / 16383)}, (_, i) => i * 16383));
        const current = await stat(target, {bigint: true});
        for (const key of ['ino', 'dev', 'ctimeNs', 'size']) assert.equal(revision.current[key], current[key]);
        await retry();
        assert.equal(await readFile(target, 'utf8'), 'retry');
      } else {
        assert.equal(revision.current, prior);
        await assert.rejects(retry(), storage);
        assert.equal(await readFile(target, 'utf8'), expected);
      }
      assert.deepEqual(await readdir(dir), ['output']);
    });
  }
}

// A transferred ArrayBuffer reports length zero even though the PNG on
// disk is complete. Never consult the live buffer for its indexed size.
const phases = ['unchanged', 'inventory', 'inventory transfer', 'raw rename', 'temporary open', 'rename', 'reader close'];
if (process.platform !== 'win32') phases.push('parent sync');
for (const phase of phases) {
  test('A21 screenshot transfer / ' + phase, async t => {
    const data = await sandbox(t), run_id = randomUUID(), dir = join(data, 'runs', run_id);
    const screenshot = Buffer.alloc(127, 137), expected = Buffer.from(screenshot);
    let staged = false, injected = false;
    const store = {run_id, evidenceDirectory: join(dir, 'artifacts'),
      committedEvidenceSizes: () => new Map(), evidenceDeadline: () => Infinity, checkWriter() {},
      stageEvidence(_, confirm) { confirm(); staged = true; }};
    const raw = phase === 'raw rename';
    const config = {evidence: {raw, screenshot: true, max_files: raw ? 2 : 1, max_bytes: raw ? 131 : 127, retain_seconds: 3600}};
    const transfer = () => {
      assert.deepEqual(new Uint8Array(structuredClone(screenshot.buffer, {transfer: [screenshot.buffer]})),
        new Uint8Array(expected));
      injected = true;
    };
    const changedBeforeWrite = ['inventory', 'inventory transfer', 'raw rename', 'temporary open', 'parent sync'].includes(phase);
    await intercept({
      async open(path, ...args) {
        const file = await open(path, ...args);
        if ((phase === 'parent sync' && path === dir) || (phase === 'temporary open' && path.endsWith('.png.tmp'))) {
          screenshot.fill(0);
          injected = true;
        }
        if (phase === 'reader close' && path.endsWith('.png')) {
          const close = file.close.bind(file);
          file.close = async () => { await close(); transfer(); };
        }
        return file;
      },
      async rename(from, to) {
        await rename(from, to);
        if (phase === 'raw rename' && to.endsWith('.raw')) { screenshot.fill(0); injected = true; }
        if (phase === 'rename' && to.endsWith('.png')) transfer();
      },
    }, async () => {
      const saving = retainEvidence(store, config, {text: 'test', screenshot});
      if (phase === 'inventory') { screenshot.fill(0); injected = true; }
      if (phase === 'inventory transfer') transfer();
      if (changedBeforeWrite) await assert.rejects(saving, storage);
      else {
        const {files: [file]} = await saving;
        assert.equal(file.bytes, expected.length);
        assert.equal(file.sha256, hash(expected));
        assert.deepEqual(await readFile(join(data, file.path)), expected);
      }
    });
    assert.equal(injected, phase !== 'unchanged');
    if (changedBeforeWrite) {
      assert.equal(staged, false);
      // An invalid PNG must not consume the only slot left for recovery.
      const remaining = await readdir(store.evidenceDirectory);
      assert.deepEqual(remaining.map(name => name.slice(-4)), raw ? ['.raw'] : []);
      const retry = await retainEvidence(store, {evidence: {...config.evidence, raw: false}},
        {text: '', screenshot: expected});
      assert.ok(staged);
      assert.equal(retry.files[0]?.sha256, hash(expected));
      assert.deepEqual(await readFile(join(data, retry.files[0].path)), expected);
    }
  });
}
