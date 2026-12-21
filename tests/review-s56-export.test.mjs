import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {mkdtemp, readFile, readdir, realpath, rm} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {after, before, test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {fixture, source} from './fixture.mjs';

const {open} = fs.promises;
const storage = {code: 'STORAGE_ERROR'};
const digest = data => createHash('sha256').update(data).digest('hex');
let site, data_dir, id, beforeExport, directory, artifact;
const saved = new Map();

async function intercept(change, operation) {
  fs.promises.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    change(path, handle);
    return handle;
  };
  syncBuiltinESMExports();
  try { return await operation(); }
  finally { fs.promises.open = open; syncBuiltinESMExports(); }
}

// Use a real interrupted journal. Only the first page is available to export.
before(async () => {
  data_dir = await realpath(await mkdtemp(join(tmpdir(), 's56-export-')));
  site = await fixture();
  const seed_urls = ['/ok?first', '/ok?second'].map(path => site.base + path);
  const request = {schema_version: '4', source_id: 'fixture', seed_urls};
  const config = source({respect_robots_txt: false,
    evidence: {raw: true, max_files: 2, max_bytes: 20000, retain_seconds: 3600},
    limits: {min_interval_ms: 0, max_attempts_per_request: 2, http_timeout_ms: 10000}});
  const seen = [];
  let writes = 0;
  await intercept((path, file) => {
    if (String(path).endsWith('.raw.tmp') && ++writes === 2) file.writeFile = async bytes => {
      await file.write(bytes.subarray(0, 1));
      throw Object.assign(new Error('fixture'), {code: 'ENOSPC'});
    };
  }, () => assert.rejects(Array.fromAsync(collect(request, {source: config, data_dir}), e => seen.push(e)), storage));
  assert.equal(writes, 2);
  id = seen[0].run_id;
  artifact = seen.find(e => e.type === 'page_result').data.evidence.files[0];
  beforeExport = await readRun(id, {data_dir});
  assert.equal(beforeExport.counts.records, 1);
  directory = join(data_dir, 'exports', id);
  for (const format of ['jsonl', 'json', 'csv']) {
    const report = await exportRun(id, {data_dir, format});
    const bytes = await readFile(join(data_dir, report.path));
    assert.equal(digest(bytes), report.sha256);
    assert.ok(bytes.includes('/ok?first'));
    saved.set(format, {path: report.path, bytes});
  }
});
after(async () => {
  await site?.close();
  if (data_dir) await rm(data_dir, {recursive: true, force: true});
});

async function rejectExport(format, change) {
  const original = saved.get(format), names = (await readdir(directory)).sort();
  let hits = 0;
  await intercept((path, handle) => {
    if (typeof path === 'string' && dirname(path) === directory) change(path, handle, () => hits++);
  }, () => assert.rejects(exportRun(id, {data_dir, format}), storage));
  assert.equal(hits, 1);
  assert.deepEqual((await readdir(directory)).sort(), names);
  assert.deepEqual(await readFile(join(data_dir, original.path)), original.bytes);
  assert.equal(digest(await readFile(join(data_dir, artifact.path))), artifact.sha256);
  assert.deepEqual(await readRun(id, {data_dir}), beforeExport);
  const retry = await exportRun(id, {data_dir, format});
  assert.deepEqual(await readFile(join(data_dir, retry.path)), original.bytes);
  assert.equal(retry.sha256, digest(original.bytes));
}

for (const format of ['jsonl', 'json', 'csv']) {
  test('A21 interrupted export / changed write buffer / ' + format, async () => {
    await rejectExport(format, (path, file, hit) => {
      if (!path.endsWith('.tmp')) return;
      const write = file.writeFile.bind(file);
      file.writeFile = async bytes => {
        const i = bytes.indexOf('/ok?first');
        if (i >= 0) { hit(); bytes[i + 1] = 120; }
        await write(bytes);
      };
    });
  });
}

for (const stage of ['temporary', 'linked']) {
  for (const [issue, count] of [
    ['oversize', n => n + 1], ['fraction', n => n + 0.5], ['infinity', () => Infinity],
    ['string', n => String(n)], ['negative', () => -1], ['zero', () => 0],
  ]) {
    test('A21 interrupted export / ' + stage + ' read / ' + issue, async () => {
      await rejectExport('jsonl', (path, file, hit) => {
        if (!path.endsWith(stage === 'linked' ? '.jsonl' : '.tmp')) return;
        const read = file.read.bind(file);
        let called = false;
        file.read = async (...args) => {
          hit();
          if (called) throw new Error('invalid count must stop the first read');
          called = true;
          const result = await read(...args);
          return {...result, bytesRead: count(result.bytesRead)};
        };
      });
    });
  }
}

test('A21 export verification leaves the interrupted page resumable', async () => {
  const rest = await Array.fromAsync(resume(id, {data_dir}));
  assert.deepEqual(site.hits.map(hit => hit.url), ['/ok?first', '/ok?second', '/ok?second']);
  assert.equal(rest.at(-1).data.status, 'success');
  assert.equal(rest.at(-1).data.counts.records, 2);
  for (const {path, bytes} of saved.values()) assert.deepEqual(await readFile(join(data_dir, path)), bytes);
});
