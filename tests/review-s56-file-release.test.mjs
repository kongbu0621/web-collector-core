import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {mkdtemp, readFile, readdir, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';
import {collect, CollectorError, exportRun, readRun, resume} from '../dist/index.js';
import {writeAtomicFile} from '../dist/storage/file-resources.js';
import {RunStore} from '../dist/storage/run-store.js';
import {fixture, source} from './fixture.mjs';

const {open, unlink, link} = fs.promises;
const posix = {skip: process.platform === 'win32'};
const storage = {code: 'STORAGE_ERROR'};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fault = code => Object.assign(new Error('private fixture detail'), {code});
async function root(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 's56-release-files-')));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

async function intercept(methods, operation) {
  const originals = Object.fromEntries(Object.keys(methods).map(name => [name, fs.promises[name]]));
  Object.assign(fs.promises, methods);
  syncBuiltinESMExports();
  try { return await operation(); }
  finally { Object.assign(fs.promises, originals); syncBuiltinESMExports(); }
}

// No bytes have been offered to the writer. An in-place write can keep
// the original inode, including during the retry after a failed fstat.
for (const stage of ['initial', 'stat failure', 'empty rebuild', 'empty chunk', 'callback failure']) {
  test('A21 untouched temporary / ' + stage, async t => {
    const dir = await root(t), temp = join(dir, 'page.raw.tmp'), target = join(dir, 'page.raw');
    await writeFile(target, 'prior');
    let changes = 0, callbacks = 0;
    const change = async () => { changes++; await writeFile(temp, 'separate content'); };
    await intercept({
      async open(path, ...args) {
        const file = await open(path, ...args);
        if (path === temp && ['initial', 'stat failure'].includes(stage)) {
          const stat = file.stat.bind(file);
          file.stat = async options => {
            if (!changes) {
              await change();
              if (stage === 'stat failure') throw fault('EIO');
            }
            return stat(options);
          };
        }
        return file;
      },
    }, () => assert.rejects(writeAtomicFile(temp, target, async writer => {
      callbacks++;
      if (stage === 'empty chunk') await writer.writeFile('');
      await change();
      if (stage === 'callback failure') throw fault('EIO');
    }), storage));
    assert.equal(changes, 1);
    assert.equal(callbacks, Number(!['initial', 'stat failure'].includes(stage)));
    assert.equal(await readFile(temp, 'utf8'), 'separate content');
    assert.equal(await readFile(target, 'utf8'), 'prior');
  });
}

for (const stage of ['ok', 'open', 'sync', 'close', 'ENOENT']) {
  test('A21 rollback directory after partial write / ' + stage, posix, async t => {
    const dir = await root(t), temp = join(dir, 'state.json.tmp'), target = join(dir, 'state.json');
    await writeFile(target, 'previous');
    const order = [], primary = new CollectorError('STORAGE_ERROR', 'write', 'Partial write.');
    await intercept({
      async unlink(path) {
        await unlink(path);
        if (path === temp) order.push('unlink');
      },
      async open(path, ...args) {
        if (path !== dir) return open(path, ...args);
        order.push('open');
        if (stage === 'open' || stage === 'ENOENT') throw fault(stage === 'open' ? 'EACCES' : 'ENOENT');
        const file = await open(path, ...args), sync = file.sync.bind(file), close = file.close.bind(file);
        file.sync = async () => { order.push('sync'); if (stage === 'sync') throw fault('EIO'); await sync(); };
        file.close = async () => { await close(); order.push('close'); if (stage === 'close') throw fault('EIO'); };
        return file;
      },
    }, () => assert.rejects(writeAtomicFile(temp, target, async writer => {
      await writer.writeFile('part');
      throw primary;
    }), error => {
      if (stage === 'ok') assert.equal(error, primary);
      else {
        assert.equal(error.code, 'STORAGE_ERROR');
        assert.equal(error.cause.errors.length, 2);
        assert.equal(error.cause.errors[0], primary);
        assert.equal(error.cause.errors[1].code, 'STORAGE_ERROR');
        assert.doesNotMatch(error.cause.errors[1].message, /private fixture/);
      }
      return true;
    }));
    assert.deepEqual(order, ['open', 'ENOENT'].includes(stage) ? ['unlink', 'open'] : ['unlink', 'open', 'sync', 'close']);
    assert.deepEqual(await readdir(dir), ['state.json']);
    assert.equal(await readFile(target, 'utf8'), 'previous');
    await writeAtomicFile(temp, target, writer => writer.writeFile('restored'));
    assert.equal(await readFile(target, 'utf8'), 'restored');
  });
}

for (const phase of ['partial', 'partial and sync', 'close', 'other content']) {
  test('A21 second material rollback and resume / ' + phase, posix, async t => {
    const data_dir = await root(t), site = await fixture();
    t.after(site.close);
    const seed_urls = ['/ok?first', '/ok?second'].map(path => site.base + path);
    const request = {schema_version: '4', source_id: 'fixture', seed_urls};
    const config = source({respect_robots_txt: false,
      evidence: {raw: true, max_files: 2, max_bytes: 20000, retain_seconds: 3600},
      limits: {min_interval_ms: 0, max_attempts_per_request: 2, http_timeout_ms: 10000}});
    const seen = [], order = [];
    let writes = 0, temp;
    await intercept({
      async unlink(path) { await unlink(path); if (path === temp) order.push('unlink'); },
      async open(path, ...args) {
        const file = await open(path, ...args);
        if (typeof path === 'string' && path.endsWith('.raw.tmp') && ++writes === 2) {
          temp = path;
          if (phase === 'other content') await writeFile(path, 'other');
          else if (phase === 'close') {
            const close = file.close.bind(file);
            file.close = async () => { await close(); throw fault('EIO'); };
          } else file.writeFile = async bytes => {
            await file.write(bytes.subarray(0, 1));
            throw fault('ENOSPC');
          };
        }
        if (temp && path === dirname(temp)) {
          const sync = file.sync.bind(file);
          file.sync = async () => {
            order.push('sync');
            if (phase === 'partial and sync') throw fault('EIO');
            await sync();
          };
        }
        return file;
      },
    }, () => assert.rejects(Array.fromAsync(collect(request, {source: config, data_dir}), e => seen.push(e)), storage));
    const id = seen[0].run_id, first = seen.find(e => e.type === 'page_result').data.evidence.files[0];
    const rows = list => list.filter(e => e.type === 'record_committed').map(e => e.data);
    const interrupted = await readRun(id, {data_dir});
    assert.equal(writes, 2);
    assert.equal(seen.at(-1).type, 'attempt_started');
    assert.equal(interrupted.counts.records, 1);
    assert.equal(interrupted.counts.pending_pages, 1);
    assert.equal(interrupted.resumable, true);
    const kept = phase === 'other content';
    assert.deepEqual(order, kept ? [] : ['unlink', 'sync']);
    if (kept) assert.equal(await readFile(temp, 'utf8'), 'other');
    else assert.deepEqual(await readdir(dirname(temp)), [basename(first.path)]);
    const previous = await exportRun(id, {data_dir, format: 'json'});
    assert.deepEqual(JSON.parse(await readFile(join(data_dir, previous.path))), rows(seen));
    const rest = await Array.fromAsync(resume(id, {data_dir}));
    assert.equal(rest.at(-1).data.status, 'success');
    assert.deepEqual(await readRun(id, {data_dir}), rest.at(-1).data);
    assert.deepEqual(site.hits.map(h => h.url), ['/ok?first', '/ok?second', '/ok?second']);
    assert.deepEqual(rows([...seen, ...rest]).map(row => row.url), seed_urls);
    const evidence = rest.find(e => e.type === 'page_result').data.evidence;
    if (kept) {
      assert.deepEqual(evidence, {files: [], omitted: [{kind: 'raw', reason: 'capacity'}]});
      assert.equal(await readFile(temp, 'utf8'), 'other');
    } else assert.equal(evidence.files[0].sha256, first.sha256);
    assert.equal(digest(await readFile(join(data_dir, first.path))), first.sha256);
    assert.equal(digest(await readFile(join(data_dir, previous.path))), previous.sha256);
  });
}

for (const name of ['writer.sqlite', 'run.sqlite']) {
  test('A21 lost ' + name + ' during export handle release', posix, async t => {
    const data_dir = await root(t);
    const request = {schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:9/unused']};
    const events = await Array.fromAsync(collect(request, {source: source(), data_dir, pause_signal: AbortSignal.abort()}));
    const id = events[0].run_id, path = join(data_dir, 'runs', id, name);
    const publish = () => exportRun(id, {data_dir, format: 'json'});
    let moved = false;
    try {
      await intercept({
        async open(filePath, flags, ...args) {
          const file = await open(filePath, flags, ...args);
          if (String(filePath).endsWith('.tmp') && typeof flags === 'number') {
            const close = file.close.bind(file);
            file.close = async () => { await close(); await rename(path, path + '.saved'); moved = true; };
          }
          return file;
        },
      }, () => assert.rejects(publish(), storage));
    } finally { if (moved) await rename(path + '.saved', path); }
    assert.ok(moved);
    const dir = join(data_dir, 'exports', id), names = await readdir(dir);
    assert.equal(names.length, 1);
    assert.equal(await readFile(join(dir, names[0]), 'utf8'), '[]\n');
    assert.equal((await publish()).records, 0);
  });
}

// The final read has already passed. Changes during handle and store
// release invalidate the report, without authorizing a second rollback.
for (const phase of ['identity', 'parent', 'leaf', 'store']) {
  for (const change of ['overwrite', 'remove', 'replace', 'read only']) {
    test('A21 export release / ' + phase + ' / ' + change, posix, async t => {
      const data_dir = await root(t);
      const request = {schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:9/unused']};
      const events = await Array.fromAsync(collect(request, {source: source(), data_dir, pause_signal: AbortSignal.abort()}));
      const id = events[0].run_id, parent = join(data_dir, 'exports'), dir = join(parent, id);
      const format = phase === 'parent' ? 'csv' : phase === 'leaf' ? 'jsonl' : 'json';
      const publish = () => exportRun(id, {data_dir, format});
      const previous = await publish(), snapshot = await readRun(id, {data_dir});
      let target, observed, first = true, hits = 0;
      const edit = async () => {
        if (!target) return;
        hits++;
        observed = await readFile(target);
        if (change === 'remove') await unlink(target);
        if (change === 'overwrite') await writeFile(target, Buffer.alloc(observed.length || 1, 88));
        if (change === 'replace') {
          await rename(target, join(data_dir, 'original'));
          await writeFile(target, 'other');
        }
      };
      const closeStore = RunStore.prototype.close;
      const mock = t.mock.method(RunStore.prototype, 'close', async function () {
        await closeStore.call(this);
        if (phase === 'store') await edit();
      });
      await intercept({
        async link(from, to) { await link(from, to); target = to; },
        async open(path, ...args) {
          const file = await open(path, ...args);
          const match = phase === 'identity' ? typeof path === 'string' && dirname(path) === dir && path.endsWith('.tmp') && typeof args[0] === 'number'
            : phase !== 'store' && path === (phase === 'parent' ? parent : dir);
          if (match && first) {
            first = false;
            const close = file.close.bind(file);
            file.close = async () => { await close(); await edit(); };
          }
          return file;
        },
      }, async () => {
        if (change === 'read only') assert.equal((await publish()).sha256, previous.sha256);
        else await assert.rejects(publish(), storage);
      });
      mock.mock.restore();
      assert.equal(hits, 1);
      assert.equal(digest(observed), previous.sha256);
      if (change === 'remove') assert.equal(fs.existsSync(target), false);
      if (change === 'replace') assert.equal(await readFile(target, 'utf8'), 'other');
      if (change === 'overwrite') assert.deepEqual(await readFile(target), Buffer.alloc(observed.length || 1, 88));
      assert.equal(digest(await readFile(join(data_dir, previous.path))), previous.sha256);
      assert.deepEqual(await readRun(id, {data_dir}), snapshot);
      assert.equal((await publish()).sha256, previous.sha256);
    });
  }
}
