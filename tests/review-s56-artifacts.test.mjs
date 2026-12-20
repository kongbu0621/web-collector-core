import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {mkdtemp, readFile, readdir, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {retainEvidence} from '../dist/storage/evidence.js';
import {fixture, source} from './fixture.mjs';

const {mkdir, open, rename} = fs.promises;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const records = events => events.filter(e => e.type === 'record_committed').map(e => e.data);
const pages = events => events.filter(e => e.type === 'page_result').map(e => e.data);
const fail = () => { throw Object.assign(new Error('private material detail'), {code: 'EIO'}); };
const rejected = error => error.code === 'STORAGE_ERROR' && !error.message.includes('private material detail');
const timestamp = 1700000000;
async function root(t) {
  const path = await mkdtemp(join(tmpdir(), 's56-material-'));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

async function intercept(methods, action) {
  const prior = Object.fromEntries(Object.keys(methods).map(name => [name, fs.promises[name]]));
  Object.assign(fs.promises, methods);
  syncBuiltinESMExports();
  try { return await action(); }
  finally { Object.assign(fs.promises, prior); syncBuiltinESMExports(); }
}

// Fix mtime before the writer records the revision. Rename itself can change
// ctime, so a same-size edit before the first post-rename stat can go unnoticed.
function fixTime(file) {
  const write = file.writeFile.bind(file);
  file.writeFile = async bytes => { await write(bytes); await file.utimes(timestamp, timestamp); };
}
async function changeBytes(path) {
  const before = await stat(path, {bigint: true}), bytes = await readFile(path);
  bytes[0] ^= 1;
  await writeFile(path, bytes);
  await utimes(path, timestamp, timestamp);
  const after = await stat(path, {bigint: true});
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'mode', 'nlink', 'uid', 'gid'])
    assert.equal(before[key], after[key]);
  return bytes;
}

const faults = ['same metadata', 'open', 'stat', 'read', 'early EOF', 'wrong bytes', 'close', 'edit on close'];
if (process.platform !== 'win32') faults.push('parent open', 'parent sync', 'parent close');
for (const phase of faults) {
  const cases = phase === 'same metadata' ? [[2, 3], [2, 2], [1, 3]] : [[2, 3]];
  for (const [attempts, slots] of cases) {
    test('A21 published second material / ' + phase + ' / attempts ' + attempts + ' / files ' + slots, async t => {
      const data_dir = await root(t), site = await fixture();
      t.after(site.close);
      const seed_urls = ['/ok?first', '/ok?second'].map(s => site.base + s);
      const request = {schema_version: '4', source_id: 'fixture', seed_urls};
      const config = source({schema_version: '4', respect_robots_txt: false,
        evidence: {raw: true, max_files: slots, max_bytes: 20000, retain_seconds: 3600},
        limits: {min_interval_ms: 0, max_attempts_per_request: attempts, http_timeout_ms: 10000, run_timeout_ms: 60000}});
      const seen = [], parent = phase.startsWith('parent ');
      let area, index = 0, published, changed, injected = false, closes = 0;
      const methods = {
        async mkdir(path, ...args) {
          const result = await mkdir(path, ...args);
          if (basename(path) === 'artifacts') { area = path; index++; }
          return result;
        },
        async rename(from, to) {
          await rename(from, to);
          if (index !== 2 || !from.endsWith('.raw.tmp')) return;
          published = to;
          if (phase === 'same metadata') { changed = await changeBytes(to); injected = true; }
        },
        async open(path, ...args) {
          if (index !== 2) return open(path, ...args);
          if (path.endsWith('.raw.tmp')) {
            const file = await open(path, ...args);
            if (phase === 'same metadata') fixTime(file);
            return file;
          }
          if (parent ? published || path !== dirname(area) : path !== published) return open(path, ...args);
          if (phase.endsWith('open')) { injected = true; fail(); }
          const file = await open(path, ...args), close = file.close.bind(file);
          file.close = async () => {
            closes++;
            await close();
            if (phase.endsWith('close') && phase !== 'edit on close') { injected = true; fail(); }
            if (phase === 'edit on close') { await writeFile(path, 'changed'); injected = true; }
          };
          if (phase === 'stat') file.stat = async () => { injected = true; fail(); };
          if (phase === 'parent sync') file.sync = async () => { injected = true; fail(); };
          if (phase === 'read' || phase === 'early EOF' || phase === 'wrong bytes') {
            const read = file.read.bind(file);
            file.read = async (...args) => {
              injected = true;
              if (phase === 'read') fail();
              if (phase === 'early EOF') return {bytesRead: 0};
              const result = await read(...args);
              args[0][0] ^= 1;
              return result;
            };
          }
          return file;
        },
      };
      await intercept(methods, () => assert.rejects(async () => {
        for await (const e of collect(request, {source: config, data_dir})) seen.push(e);
      }, rejected));
      assert.ok(injected);
      assert.equal(closes, phase.endsWith('open') ? 0 : 1);
      assert.equal(seen.at(-1).type, 'attempt_started');
      assert.equal(pages(seen).length, 1);
      assert.deepEqual(records(seen).map(r => r.url), seed_urls.slice(0, 1));
      const id = seen[0].run_id, initial = await readRun(id, {data_dir});
      assert.equal(initial.lifecycle_state, 'running');
      assert.equal(initial.resumable, true);
      assert.equal(initial.counts.records, 1);
      assert.equal(initial.counts.pending_pages, 1);
      assert.equal(initial.counts.attempts, 2);
      const first = pages(seen)[0].evidence.files[0];
      const checkFirst = async () => assert.equal(digest(await readFile(join(data_dir, first.path))), first.sha256);
      const exported = async () => {
        const ex = await exportRun(id, {data_dir, format: 'json'});
        return JSON.parse(await readFile(join(data_dir, ex.path), 'utf8'));
      };
      await checkFirst();
      assert.deepEqual(await exported(), records(seen));
      assert.equal(!!published, !parent);
      const orphan = published && await readFile(published);
      if (changed) assert.deepEqual(orphan, changed);
      const entries = await readdir(area);
      assert.ok(entries.every(name => name.endsWith('.raw')));
      assert.equal(entries.length, parent ? 1 : 2);

      const rest = await Array.fromAsync(resume(id, {data_dir}));
      const end = await readRun(id, {data_dir}), [page] = pages(rest);
      assert.deepEqual(end, rest.at(-1).data);
      assert.deepEqual(await exported(), records([...seen, ...rest]));
      assert.equal(end.counts.pending_pages, 0);
      await checkFirst();
      if (published) assert.deepEqual(await readFile(published), orphan);
      const hits = ['/ok?first', '/ok?second'];
      if (attempts === 1) {
        assert.equal(end.status, 'partial');
        assert.equal(page.error.code, 'BUDGET_EXCEEDED');
        assert.deepEqual(records(rest), []);
      } else {
        hits.push('/ok?second');
        assert.equal(end.status, 'success');
        assert.deepEqual(records(rest).map(r => r.url), seed_urls.slice(1));
        if (slots === 2) assert.deepEqual(page.evidence, {files: [], omitted: [{kind: 'raw', reason: 'capacity'}]});
        else {
          const [file] = page.evidence.files;
          assert.notEqual(join(data_dir, file.path), published);
          assert.equal(digest(await readFile(join(data_dir, file.path))), file.sha256);
          assert.equal(file.sha256, first.sha256);
        }
      }
      assert.deepEqual(site.hits.map(h => h.url), hits);
    });
  }
}

async function capture(t) {
  const data_dir = await root(t), run_id = randomUUID(), dir = join(data_dir, 'runs', run_id);
  await mkdir(dir, {recursive: true});
  const area = join(dir, 'artifacts');
  const store = {run_id, evidenceDirectory: area, committedEvidenceSizes: () => new Map(),
    checkWriter() {}, evidenceDeadline: () => Infinity, stageEvidence: (_, confirm) => confirm()};
  const save = (screenshot, raw = false) => retainEvidence(store, {
    evidence: {raw, screenshot: true, max_files: 3, max_bytes: 1048576, retain_seconds: 3600},
  }, {text: 'sample', screenshot});
  return {data_dir, area, dir, save};
}

for (const raw of [false, true]) {
  test('A21 screenshot rejects changed bytes after rename / raw=' + raw, async t => {
    const {save, area} = await capture(t);
    let changed;
    await intercept({
      async open(path, ...args) {
        const file = await open(path, ...args);
        if (path.endsWith('.png.tmp')) fixTime(file);
        return file;
      },
      async rename(path, to) {
        await rename(path, to);
        if (to.endsWith('.png')) changed = await changeBytes(to);
      },
    }, () => assert.rejects(save(Buffer.from([137, 80, 78, 71]), raw), rejected));
    assert.ok(changed);
    const files = await readdir(area);
    assert.equal(files.length, raw ? 2 : 1);
    assert.deepEqual(await readFile(join(area, files.find(n => n.endsWith('.png')))), changed);
  });
}

test('A21 digest follows the written screenshot if the original buffer is reused', async t => {
  const {save, data_dir} = await capture(t), bytes = Buffer.from([137, 80, 78, 71]);
  const prior = Buffer.from(bytes);
  const result = await intercept({async rename(from, to) {
    await rename(from, to);
    if (to.endsWith('.png')) bytes.fill(0);
  }}, () => save(bytes));
  const [entry] = result.files;
  assert.notDeepEqual(prior, bytes);
  assert.deepEqual(await readFile(join(data_dir, entry.path)), prior);
  assert.equal(entry.sha256, digest(prior));
});

for (const length of [0, 1, 131072, 262181]) {
  test('A21 published screenshot handles short reads / bytes ' + length, async t => {
    const {save, data_dir} = await capture(t), bytes = Buffer.alloc(length, 173);
    const offsets = [];
    const result = await intercept({async open(path, ...args) {
      const file = await open(path, ...args);
      if (path.endsWith('.png')) {
        const read = file.read.bind(file);
        file.read = (buffer, offset, size, position) => {
          offsets.push(position);
          assert.ok(size <= 131072);
          return read(buffer, offset, Math.min(32767, size), position);
        };
      }
      return file;
    }}, () => save(bytes));
    assert.deepEqual(offsets, Array.from({length: Math.ceil(length / 32767)}, (_, i) => i * 32767));
    const [entry] = result.files;
    assert.equal(entry.sha256, digest(bytes));
    assert.deepEqual(await readFile(join(data_dir, entry.path)), bytes);
  });
}

test('A21 retry syncs the parent even when the first attempt already created artifacts',
  {skip: process.platform === 'win32'}, async t => {
    const {save, area, dir} = await capture(t);
    let syncs = 0;
    await intercept({async open(path, ...args) {
      const file = await open(path, ...args);
      if (path === dir) {
        const sync = file.sync.bind(file);
        file.sync = async () => { if (++syncs === 1) fail(); await sync(); };
      }
      return file;
    }}, async () => {
      await assert.rejects(save(Buffer.from('first')), rejected);
      assert.deepEqual(await readdir(area), []);
      const result = await save(Buffer.from('second'), true);
      assert.equal(result.files.length, 2);
    });
    assert.equal(syncs, 2);
  });
