import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {link, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {after, before, test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {fixture, source} from './fixture.mjs';

const {open} = fs.promises;
const formats = ['jsonl', 'json', 'csv'], saved = new Map();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Object.assign(new Error('private export detail'), {code}); };
let site, data_dir, id, snapshot, directory, artifacts;

async function intercept(change, operation) {
  fs.promises.open = async (path, flags, ...args) => {
    const file = await open(path, flags, ...args);
    if (flags === 'wx+' || flags === 'wx') change(path, file);
    return file;
  };
  syncBuiltinESMExports();
  try { await operation(); }
  finally { fs.promises.open = open; syncBuiltinESMExports(); }
}

// Keep two committed rows so even JSONL can exceed its budget *after*
// writing a whole record. Raw evidence for the next page fails mid-write.
before(async () => {
  data_dir = await realpath(await mkdtemp(join(tmpdir(), 's56-export-prefix-')));
  site = await fixture();
  const seed_urls = ['first', 'second', 'third'].map(name => site.base + '/ok?' + name);
  const request = {schema_version: '4', source_id: 'fixture', seed_urls};
  const config = source({respect_robots_txt: false,
    evidence: {raw: true, max_files: 3, max_bytes: 20000, retain_seconds: 3600},
    limits: {min_interval_ms: 0, http_timeout_ms: 10000, max_attempts_per_request: 2}});
  const seen = [];
  let writes = 0;
  await intercept((path, file) => {
    if (path.endsWith('.raw.tmp') && ++writes === 3) file.writeFile = async bytes => {
      await file.write(bytes.subarray(0, 1));
      fail('ENOSPC');
    };
  }, () => assert.rejects(Array.fromAsync(collect(request, {source: config, data_dir}), event => seen.push(event)),
    {code: 'STORAGE_ERROR'}));
  assert.equal(writes, 3);
  id = seen[0].run_id;
  artifacts = seen.filter(event => event.type === 'page_result').map(event => event.data.evidence.files[0]);
  assert.equal(artifacts.length, 2);
  snapshot = await readRun(id, {data_dir});
  assert.equal(snapshot.counts.records, 2);
  directory = join(data_dir, 'exports', id);
  for (const format of formats) {
    const report = await exportRun(id, {data_dir, format});
    const bytes = await readFile(join(data_dir, report.path));
    assert.equal(digest(bytes), report.sha256);
    saved.set(format, {path: report.path, bytes});
  }
});
after(async () => {
  await site?.close();
  if (data_dir) await rm(data_dir, {recursive: true, force: true});
});

async function interrupted(format, phase, change) {
  const original = saved.get(format), names = await readdir(directory);
  const stop = new AbortController(), options = {data_dir, format, signal: stop.signal};
  const primary = phase === 'budget' ? 'BUDGET_EXCEEDED' : phase.startsWith('cancel') ? 'CANCELLED' : 'STORAGE_ERROR';
  if (phase === 'budget') options.max_bytes = format === 'json' ? 1 : original.bytes.indexOf(10) + 1;
  const keep = change !== 'own' && change !== 'short reads';
  const writeFault = ['partial', 'first chunk', 'zero bytes', 'whole chunk'].includes(phase);
  let temporary, retained, hits = 0, closes = 0, reads = 0, error, failedWrite = false;
  const modify = async () => {
    const bytes = await readFile(temporary);
    if (!keep) return;
    if (change === 'alias') await link(temporary, temporary + '.alias');
    if (change === 'truncate') await writeFile(temporary, Buffer.alloc(0));
    if (change === 'append') await writeFile(temporary, Buffer.concat([bytes, Buffer.from('peer')]));
    if (['first', 'last', 'close'].includes(change)) {
      const before = await stat(temporary);
      bytes[change === 'first' ? 0 : bytes.length - 1] ^= 1;
      await writeFile(temporary, bytes);
      const after = await stat(temporary);
      assert.equal(before.ino, after.ino);
      assert.equal(before.size, after.size);
    }
    retained = await readFile(temporary);
  };
  await intercept((path, file) => {
    if (dirname(path) !== directory || !path.endsWith('.tmp')) return;
    temporary = path;
    const write = file.writeFile.bind(file), close = file.close.bind(file), read = file.read.bind(file);
    file.close = async () => { closes++; await close(); if (change === 'close') await modify(); };
    file.read = async (buffer, start, size, offset) => {
      reads++;
      if (change === 'read error') fail('EIO');
      if (change === 'invalid count') {
        await read(buffer, start, size, offset);
        return {bytesRead: size + 1};
      }
      return read(buffer, start, change === 'short reads' ? Math.min(17, size) : size, offset);
    };
    if (phase === 'sync' || phase === 'cancel at sync') {
      file.sync = async () => {
        hits++;
        await modify();
        if (phase === 'sync') fail('EIO');
        stop.abort();
      };
      return;
    }
    let calls = 0;
    file.writeFile = async bytes => {
      calls++;
      if (writeFault && phase !== 'first chunk' && calls === 1) return write(bytes);
      hits++;
      if (writeFault) {
        const split = bytes.indexOf('测') + 1; // Split a multibyte character.
        assert.ok(split > 0 && split < bytes.length);
        const end = phase === 'zero bytes' ? 0 : phase === 'whole chunk' ? bytes.length : split;
        // The altered buffer and the file now agree with one another.
        // Only the hash taken before handing the buffer to fs can reject it.
        if (change === 'buffer') bytes[0] ^= 1;
        if (end) await write(bytes.subarray(0, end));
        if (change !== 'close') await modify();
        failedWrite = true;
        fail('ENOSPC');
      }
      await write(bytes);
      if (change !== 'close') await modify();
      if (phase === 'cancel') stop.abort();
    };
  }, () => assert.rejects(exportRun(id, options), cause => { error = cause; return true; }));
  assert.equal(hits, 1);
  assert.equal(closes, 1);
  assert.equal(failedWrite, writeFault);
  assert.equal(Buffer.isBuffer(retained), keep);
  if (change === 'short reads') assert.ok(reads > 1);
  if (change === 'read error' || change === 'invalid count') assert.equal(reads, 1);
  const added = [];
  if (retained) {
    assert.deepEqual(await readFile(temporary), retained);
    added.push(basename(temporary));
    if (change === 'alias') {
      assert.deepEqual(await readFile(temporary + '.alias'), retained);
      added.push(basename(temporary) + '.alias');
    }
  }
  assert.deepEqual((await readdir(directory)).sort(), [...names, ...added].sort());
  assert.equal(error.code, keep ? 'STORAGE_ERROR' : primary);
  const causes = error.cause?.errors ?? [error];
  assert.deepEqual(causes.map(e => e.code), keep ? [primary, 'STORAGE_ERROR'] : [primary]);
  for (const cause of causes) assert.doesNotMatch(cause.message, /private export detail/);
  assert.deepEqual(await readRun(id, {data_dir}), snapshot);
  const retry = await exportRun(id, {data_dir, format});
  assert.deepEqual(await readFile(join(data_dir, retry.path)), original.bytes);
  if (retained) assert.deepEqual(await readFile(temporary), retained);
}

for (const format of formats) {
  for (const phase of ['partial', 'budget', 'cancel', 'sync', 'cancel at sync']) {
    for (const change of ['own', 'last']) {
      test('A21 export prefix / ' + [format, phase, change].join(' / '), () => interrupted(format, phase, change));
    }
  }
}
for (const change of ['first', 'truncate', 'append', 'alias', 'close', 'buffer', 'short reads', 'read error', 'invalid count']) {
  test('A21 export partial JSONL / ' + change, () => interrupted('jsonl', 'partial', change));
}
for (const phase of ['first chunk', 'zero bytes', 'whole chunk']) {
  for (const change of ['own', 'last']) {
    test('A21 export JSONL / ' + phase + ' / ' + change, () => interrupted('jsonl', phase, change));
  }
}

test('A21 failed exports preserve prior files and resume only the missing page', async () => {
  const events = await Array.fromAsync(resume(id, {data_dir}));
  assert.deepEqual(site.hits.map(hit => hit.url), ['/ok?first', '/ok?second', '/ok?third', '/ok?third']);
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal(events.at(-1).data.counts.records, 3);
  for (const {path, sha256} of artifacts) assert.equal(digest(await readFile(join(data_dir, path))), sha256);
  for (const [format, {path, bytes}] of saved) {
    assert.deepEqual(await readFile(join(data_dir, path)), bytes);
    const report = await exportRun(id, {data_dir, format});
    assert.equal(report.records, 3);
    assert.equal(digest(await readFile(join(data_dir, report.path))), report.sha256);
  }
});
