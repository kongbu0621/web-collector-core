import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {collect, executeCleanup, planCleanup, pruneLocal, readRun, resume, validateConfig} from '../dist/index.js';
import {readBoundedFile} from '../dist/storage/bounded-file.js';
import {inventory} from '../dist/storage/cleanup-files.js';
import {SessionStore} from '../dist/storage/session-store.js';
import {fixture, source} from './fixture.mjs';

async function root(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 's56-input-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

// Use the real bytes and handle. Change only the count returned to the caller.
async function withReads(path, count, action, {cap = Infinity, atOpen = 1} = {}) {
  const {open} = fs.promises;
  let opened = 0, closed = 0, reads = 0;
  fs.promises.open = async (name, ...args) => {
    const file = await open(name, ...args);
    if (name !== path) return file;
    const inject = ++opened === atOpen;
    const read = file.read.bind(file), close = file.close.bind(file);
    file.read = async (buffer, offset, length, position) => {
      const result = await read(buffer, offset, Math.min(length, cap), position);
      if (inject) result.bytesRead = count(result.bytesRead, length, ++reads);
      return result;
    };
    file.close = async () => { closed++; await close(); };
    return file;
  };
  syncBuiltinESMExports();
  try { await action(); }
  finally { fs.promises.open = open; syncBuiltinESMExports(); }
  assert.equal(opened, atOpen);
  assert.equal(closed, opened);
  return reads;
}

const target = {source_id: 'fixture', backend: 'impit', session_ref: 'local'};
async function session(t, expired) {
  const data_dir = await root(t), store = new SessionStore();
  const path = join(data_dir, 'sessions', 'fixture', 'impit', 'local', 'state.json');
  const config = validateConfig(source({session_ref: 'local'}));
  const open = () => store.open(data_dir, config, 'impit', 'fixture');
  t.after(() => store.close());
  await open();
  store.state = {marker: 'saved'};
  await store.save();
  await store.close();
  const saved = JSON.parse(await readFile(path));
  if (expired) saved.expires_at = 1;
  // The invalid result can arrive in a new buffer after an exact chunk.
  const bytes = Buffer.from(JSON.stringify(saved).padEnd(65536));
  await writeFile(path, bytes);
  return {data_dir, path, bytes, open, store};
}

for (const [label, value] of [['missing', undefined], ['null', null], ['NaN', NaN],
  ['false', false], ['empty string', ''], ['bigint zero', 0n]]) {
  for (const apply of [false, true]) {
    test('A21 session prune / apply=' + apply + ' / invalid EOF ' + label, async t => {
      const {data_dir, path, bytes} = await session(t, true);
      const prune = () => pruneLocal({data_dir, target, apply});
      await withReads(path, n => n || value, () => assert.rejects(prune(), {code: 'STORAGE_ERROR'}));
      assert.deepEqual(await readFile(path), bytes);
      const retry = await prune();
      assert.equal(retry.expired_files, 1);
      assert.equal(retry.removed, Number(apply));
      if (apply) await assert.rejects(readFile(path), {code: 'ENOENT'});
      else assert.deepEqual(await readFile(path), bytes);
    });
  }
}

for (const expired of [false, true]) {
  test('A21 session open preserves unreadable state / expired=' + expired, async t => {
    const {path, bytes, open, store} = await session(t, expired);
    await withReads(path, n => n || NaN, () => assert.rejects(open(), {code: 'STORAGE_ERROR'}));
    assert.deepEqual(store.state, {});
    assert.deepEqual(await readFile(path), bytes);
    await open();
    assert.deepEqual(store.state, expired ? {} : {marker: 'saved'});
    if (expired) await assert.rejects(readFile(path), {code: 'ENOENT'});
    else assert.deepEqual(await readFile(path), bytes);
  });
}

test('A21 resume stops before page two on invalid session EOF, then reuses the first page session', async t => {
  const data_dir = await root(t), site = await fixture(), pause = new AbortController();
  t.after(() => site.close());
  const options = {data_dir, pause_signal: pause.signal, source: source({session_ref: 'local',
    respect_robots_txt: false, limits: {min_interval_ms: 0, http_timeout_ms: 10000, run_timeout_ms: 60000}})};
  const paths = ['/set-session', '/read-http-session'], seed_urls = paths.map(path => site.base + path);
  const initial = [];
  for await (const event of collect({schema_version: '4', source_id: 'fixture', seed_urls}, options)) {
    initial.push(event);
    if (event.type === 'record_committed') pause.abort();
  }
  assert.equal(initial.at(-1).type, 'run_paused');
  const id = initial[0].run_id, records = join(data_dir, 'runs', id, 'records.jsonl');
  const path = join(data_dir, 'sessions', 'fixture', 'impit', 'local', 'state.json');
  const saved = await readFile(path), first = await readFile(records), events = [];
  await withReads(path, n => n || undefined, () => assert.rejects(async () => {
    for await (const event of resume(id, {data_dir})) events.push(event);
  }, {code: 'STORAGE_ERROR'}));
  assert.ok(!events.some(e => ['attempt_started', 'record_committed', 'run_finished'].includes(e.type)));
  assert.deepEqual(site.hits.map(h => h.url), paths.slice(0, 1));
  assert.deepEqual(await readFile(path), saved);
  assert.deepEqual(await readFile(records), first);
  assert.equal((await readRun(id, {data_dir})).resumable, true);
  const retry = await Array.fromAsync(resume(id, {data_dir}));
  assert.deepEqual(site.hits.map(h => h.url), paths);
  const added = retry.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.deepEqual(added.map(r => r.payload.title), ['cookie:yes']);
  assert.deepEqual((await readFile(records, 'utf8')).trim().split('\n').map(JSON.parse), [JSON.parse(first), ...added]);
  assert.equal(retry.at(-1).data.status, 'success');
  assert.deepEqual(await readRun(id, {data_dir}), retry.at(-1).data);
});

for (const [apply, atOpen] of [[false, 1], [true, 1], [true, 2]]) {
  test('A21 incomplete receipt read blocks pending deletion / apply=' + apply + ' / open=' + atOpen,
    {skip: apply && process.platform !== 'linux'}, async t => {
      const data_dir = await root(t), id = randomUUID(), folder = join(data_dir, 'cleanup', id);
      const area = join(folder, 'run'), file = join(area, 'state.json'), path = join(folder, 'receipt.json');
      await mkdir(area, {recursive: true});
      await writeFile(file, 'data');
      const items = await inventory(area, 'run', () => {}, t.signal);
      const receipt = JSON.stringify({schema_version: '1', run_id: id, operation_id: randomUUID(),
        created_at: new Date().toISOString(), state: 'deleting', finished_at: null, source_id: 'fixture',
        snapshot_seq: 1, files: 1, bytes: 4, items});
      await writeFile(path, receipt);
      const run = () => (apply ? executeCleanup : planCleanup)({data_dir, run_ids: [id]});
      await withReads(path, n => n || false, async () => {
        const report = await run();
        assert.equal(report.scan_complete, atOpen === 2);
        const entry = report.entries.find(entry => entry.run_id === id);
        assert.equal(entry.reason, 'unreadable');
        if (atOpen === 2) assert.equal(entry.outcome, 'failed');
        if (apply) assert.equal(report.status, 'partial');
      }, {atOpen});
      assert.equal(await readFile(path, 'utf8'), receipt);
      assert.equal(await readFile(file, 'utf8'), 'data');
      const retry = await run();
      assert.equal(retry.scan_complete, true);
      if (apply) {
        assert.equal(retry.status, 'completed');
        await assert.rejects(readFile(file), {code: 'ENOENT'});
      } else assert.equal(retry.entries.find(entry => entry.run_id === id).reason, 'cleanup_pending');
    });
}

for (const [label, bad] of [['negative', () => -1], ['fraction', () => 1.5],
  ['over remaining', length => length + 1], ['numeric string', () => '1'], ['infinity', () => Infinity]]) {
  test('A21 stop before advancing a partial buffer / ' + label, async t => {
    const path = join(await root(t), 'input');
    await writeFile(path, 'abcdefgh');
    const reads = await withReads(path, (n, length, i) => i === 2 ? bad(length) : n,
      () => assert.rejects(readBoundedFile(path, 8), /Invalid local file read count/), {cap: 4});
    assert.equal(reads, 2);
  });
}

for (const size of [0, 65535, 65536, 65537]) {
  test('A21 short reads with numeric EOF / ' + size, async t => {
    const path = join(await root(t), 'input'), bytes = Buffer.alloc(size, 97);
    await writeFile(path, bytes);
    await withReads(path, n => n, async () => {
      assert.deepEqual(await readBoundedFile(path, Math.max(1, size)), bytes);
    }, {cap: 257});
  });
}

// The standalone installer fills a known length, so even zero is premature.
for (const [label, count] of [['excess', n => n + 1], ['fraction', n => n + 0.5],
  ['numeric string', String], ['zero', () => 0], ['short reads', n => n]]) {
  test('S5.5 installer metadata after a short read / ' + label, async t => {
    const {readMetadata} = await import('../scripts/install-browsers.mjs');
    const path = join(await root(t), 'metadata');
    await writeFile(path, '{"id":1}');
    const reads = await withReads(path, (n, _, i) => i === 2 ? count(n) : n, async () => {
      if (label === 'short reads') assert.deepEqual((await readMetadata(path)).value, {id: 1});
      else await assert.rejects(readMetadata(path), /Incomplete Browser lock/);
    }, {cap: 4});
    assert.equal(reads, 2);
  });
}
