import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {appendFile, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {writeAtomicFile} from '../dist/storage/file-resources.js';
import {fixture, source} from './fixture.mjs';

const storage = {code: 'STORAGE_ERROR'};
const fault = code => Object.assign(new Error('private file detail'), {code});
const missing = path => assert.rejects(readFile(path), {code: 'ENOENT'});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function root(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 's56-partial-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

async function onOpen(wrap, action) {
  const {open} = fs.promises;
  fs.promises.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    wrap(path, handle);
    return handle;
  };
  syncBuiltinESMExports();
  try { await action(); }
  finally { fs.promises.open = open; syncBuiltinESMExports(); }
}

// Another descriptor can modify the original inode before the writer
// obtains its first post-write stat, with or without a subsequent error.
for (const interrupted of [true, false]) {
  for (const other of ['peer', 'p', 'longer', 'append']) {
    test('A21 same temporary inode / ' + other + ' / interrupted=' + interrupted, async t => {
      const out = join(await root(t), 'state.json'), temp = out + '.tmp';
      await writeFile(out, 'committed');
      const primary = new CollectorError('STORAGE_ERROR', 'write', 'Interrupted.');
      await assert.rejects(writeAtomicFile(temp, out, async writer => {
        await writer.writeFile('ours');
        const before = await stat(temp);
        if (other === 'append') await appendFile(temp, 'peer');
        else await writeFile(temp, other);
        assert.equal((await stat(temp)).ino, before.ino);
        if (interrupted) throw primary;
      }), storage);
      assert.equal(await readFile(out, 'utf8'), 'committed');
      assert.equal(await readFile(temp, 'utf8'), other === 'append' ? 'ourspeer' : other);
    });
  }
}

// A successful write and an equal size do not establish ownership if
// sync or the first verification read fails before the digest is known.
for (const phase of ['sync', 'read', 'early EOF', 'invalid count']) {
  for (const peer of [false, true]) {
    test('A21 complete temporary / ' + phase + ' / peer=' + peer, async t => {
      const out = join(await root(t), 'state.json'), temp = out + '.tmp';
      const ours = 'a'.repeat(65536) + 'A', other = ours.slice(0, -1) + 'B';
      await writeFile(out, 'previous');
      let hits = 0, closes = 0;
      const primary = new CollectorError('STORAGE_ERROR', 'write', 'Interrupted.');
      await onOpen((path, file) => {
        if (path !== temp) return;
        const close = file.close.bind(file), read = file.read.bind(file);
        file.close = async () => { closes++; await close(); };
        if (phase === 'sync') file.sync = async () => { hits++; throw primary; };
        else file.read = async (buffer, offset, length, position) => {
          if (position < 65536) return read(buffer, offset, length, position);
          hits++;
          if (phase === 'read') throw fault('EIO');
          return {buffer, bytesRead: phase === 'early EOF' ? 0 : length + 1};
        };
      }, () => assert.rejects(writeAtomicFile(temp, out, async writer => {
        await writer.writeFile(ours);
        if (peer) await writeFile(temp, other);
      }), storage));
      assert.equal(hits, 1);
      assert.equal(closes, 1);
      assert.equal(await readFile(out, 'utf8'), 'previous');
      if (peer) assert.equal(await readFile(temp, 'utf8'), other);
      else await missing(temp);
    });
  }
}

for (const phase of ['short reads', 'error', 'EOF', 'fraction', 'oversize', 'wrong bytes', 'changed on close']) {
  test('A21 cleanup-only readback / ' + phase, async t => {
    const out = join(await root(t), 'state.json'), temp = out + '.tmp';
    const bytes = Buffer.alloc(65539, 42);
    let calls = 0, closes = 0, actual = bytes, failure;
    await onOpen((path, file) => {
      if (path !== temp) return;
      const readv = file.readv.bind(file), close = file.close.bind(file);
      file.read = async () => { throw fault('EIO'); };
      file.readv = async ([chunk], position) => {
        calls++;
        assert.ok(chunk.length <= 65536);
        if (position >= 65536) {
          if (phase === 'error') throw fault('EIO');
          if (phase === 'EOF') return {bytesRead: 0};
          if (phase === 'fraction') return {bytesRead: 0.5};
          if (phase === 'oversize') return {bytesRead: chunk.length + 1};
        }
        const result = await readv([phase === 'short reads' ? chunk.subarray(0, 257) : chunk], position);
        if (phase === 'wrong bytes') chunk[0] ^= 1;
        return result;
      };
      file.close = async () => {
        closes++;
        await close();
        if (phase === 'changed on close') {
          actual = Buffer.from('other');
          await writeFile(temp, actual);
        }
      };
    }, async () => {
      try { await writeAtomicFile(temp, out, writer => writer.writeFile(bytes)); }
      catch (error) { failure = error; }
    });
    assert.equal(failure?.code, 'STORAGE_ERROR');
    assert.equal(calls, phase === 'short reads' ? Math.ceil(bytes.length / 257) : 2);
    assert.equal(closes, 1);
    await missing(out);
    if (phase === 'short reads') await missing(temp);
    else {
      assert.deepEqual(await readFile(temp), actual);
      assert.deepEqual(failure.cause.errors.map(e => e.code), ['STORAGE_ERROR', 'STORAGE_ERROR']);
      for (const e of failure.cause.errors) assert.doesNotMatch(e.message, /private file detail/);
    }
  });
}

// Simulate a failed second write after a complete line. The cut can be
// inside a UTF-8 character. Never decode the partial bytes to compare them.
for (const binary of [true, false]) {
  for (const phase of ['empty', 'short', 'full', 'head changed', 'tail changed', 'too long',
    'truncated head', 'read error', 'early EOF', 'invalid count', 'short reads']) {
    test('A21 interrupted stream / binary=' + binary + ' / ' + phase, async t => {
      const out = join(await root(t), 'records.jsonl'), temp = out + '.tmp';
      await writeFile(out, 'previous');
      const head = Buffer.from('x'.repeat(65535) + '\n'), tail = Buffer.from('中文');
      const count = phase === 'empty' ? 0 : phase === 'full' ? tail.length : 2;
      const primary = new CollectorError('STORAGE_ERROR', 'write', 'Interrupted.');
      let calls = 0, closes = 0, bytes, failure;
      await onOpen((path, file) => {
        if (path !== temp) return;
        const write = file.writeFile.bind(file), read = file.read.bind(file), close = file.close.bind(file);
        file.close = async () => { closes++; await close(); };
        file.writeFile = async data => {
          if (++calls === 1) return write(data);
          bytes = Buffer.concat([head, Buffer.from(data).subarray(0, count)]);
          await write(bytes.subarray(head.length));
          if (phase === 'head changed') bytes[0] ^= 1;
          if (phase === 'tail changed') bytes[head.length] ^= 1;
          if (phase === 'too long') bytes = Buffer.concat([bytes, Buffer.alloc(tail.length)]);
          if (phase === 'truncated head') bytes = bytes.subarray(0, head.length - 1);
          if (['head changed', 'tail changed', 'too long', 'truncated head'].includes(phase))
            await writeFile(temp, bytes);
          throw primary;
        };
        file.read = async (buffer, offset, length, position) => {
          assert.ok(length <= 65536);
          if (position >= head.length) {
            if (phase === 'read error') throw fault('EIO');
            if (phase === 'early EOF') return {buffer, bytesRead: 0};
            if (phase === 'invalid count') return {buffer, bytesRead: NaN};
          }
          return read(buffer, offset, phase === 'short reads' ? Math.min(257, length) : length, position);
        };
      }, async () => {
        try {
          await writeAtomicFile(temp, out, async writer => {
            await writer.writeFile(head.toString());
            await writer.writeFile(binary ? tail : tail.toString());
          });
        } catch (error) { failure = error; }
      });
      assert.equal(calls, 2);
      assert.equal(closes, 1);
      assert.equal(await readFile(out, 'utf8'), 'previous');
      if (['empty', 'short', 'full', 'short reads'].includes(phase)) {
        assert.equal(failure, primary);
        await missing(temp);
      } else {
        assert.deepEqual(await readFile(temp), bytes);
        assert.equal(failure.cause.errors[0], primary);
        assert.equal(failure.cause.errors[1].code, 'STORAGE_ERROR');
        assert.doesNotMatch(failure.cause.errors[1].message, /private file/);
      }
    });
  }
}

test('A21 a reused binary buffer cannot authorize removal of matching replacement bytes', async t => {
  const out = join(await root(t), 'capture.png'), temp = out + '.tmp';
  await onOpen((path, file) => {
    if (path !== temp) return;
    file.writeFile = async data => {
      data.fill(42);
      await file.write(data.subarray(0, 2));
      throw fault('ENOSPC');
    };
  }, () => assert.rejects(writeAtomicFile(temp, out, writer => writer.writeFile(Uint8Array.of(1, 2, 3)))));
  await missing(out);
  assert.deepEqual(await readFile(temp), Buffer.of(42, 42));
});

for (const phase of ['own prefix', 'peer prefix', 'read failure']) {
  test('A21 second raw file ENOSPC and resume / ' + phase, async t => {
    const data_dir = await root(t), site = await fixture();
    t.after(site.close);
    const urls = ['/ok?first', '/ok?second'], seed_urls = urls.map(p => site.base + p);
    const config = source({respect_robots_txt: false,
      evidence: {raw: true, max_files: 2, max_bytes: 20000, retain_seconds: 3600},
      limits: {min_interval_ms: 0, max_attempts_per_request: 2, http_timeout_ms: 10000}});
    const seen = [], request = {schema_version: '4', source_id: 'fixture', seed_urls};
    let writes = 0, temp, partial;
    await onOpen((path, file) => {
      if (!String(path).endsWith('.raw.tmp') || ++writes !== 2) return;
      temp = path;
      file.writeFile = async data => {
        partial = Buffer.from(data.subarray(0, 3));
        await file.write(partial);
        if (phase === 'peer prefix') {
          partial[0] ^= 1;
          await writeFile(temp, partial);
        }
        throw fault('ENOSPC');
      };
      if (phase === 'read failure') file.read = async () => { throw fault('EIO'); };
    }, () => assert.rejects(Array.fromAsync(collect(request, {data_dir, source: config}), e => seen.push(e)), storage));
    assert.equal(writes, 2);
    assert.equal(seen.at(-1).type, 'attempt_started');
    const id = seen[0].run_id, prior = await readRun(id, {data_dir});
    assert.equal(prior.resumable, true);
    assert.equal(prior.counts.records, 1);
    assert.equal(prior.counts.pending_pages, 1);
    const first = seen.find(e => e.type === 'page_result').data.evidence.files[0];
    const kept = phase !== 'own prefix';
    if (kept) assert.deepEqual(await readFile(temp), partial);
    else await missing(temp);
    const rest = await Array.fromAsync(resume(id, {data_dir}));
    assert.deepEqual(site.hits.map(h => h.url), [urls[0], urls[1], urls[1]]);
    const second = rest.find(e => e.type === 'page_result').data.evidence;
    if (kept) {
      assert.deepEqual(second, {files: [], omitted: [{kind: 'raw', reason: 'capacity'}]});
      assert.deepEqual(await readFile(temp), partial);
    } else assert.equal(second.files[0].sha256, first.sha256);
    assert.equal(digest(await readFile(join(data_dir, first.path))), first.sha256);
    const records = [...seen, ...rest].filter(e => e.type === 'record_committed').map(e => e.data);
    assert.deepEqual(records.map(row => row.url), seed_urls);
    const report = await exportRun(id, {data_dir, format: 'json'});
    assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path))), records);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.deepEqual(await readRun(id, {data_dir}), rest.at(-1).data);
  });
}
