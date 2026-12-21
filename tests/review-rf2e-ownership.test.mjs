import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { once } from 'node:events';
import workers from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { link, lstat, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, executeCleanup, exportRun, hash, pruneLocal, readRun, resume, validateConfig } from '../dist/index.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { LocalLock } from '../dist/storage/local-lock.js';
import { RunStore } from '../dist/storage/run-store.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'rf2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function intercept(object, key, wrap, work) {
  const original = object[key];
  object[key] = wrap(original);
  syncBuiltinESMExports();
  try { return await work(); }
  finally { object[key] = original; syncBuiltinESMExports(); }
}

function config() {
  const frozen = { source: validateConfig(source()), source_adapter: null,
    request: { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/sample'] } };
  return { ...frozen, config_hash: hash(frozen), binding: 'fixture' };
}

async function claim(path) {
  const next = new LocalLock();
  try { await next.acquire(path, false); }
  finally { await next.close(); }
}

async function change(path, kind) {
  if (kind === 'link') return link(path, path + '.other');
  await rename(path, path + '.saved');
  if (kind === 'replace') await writeFile(path, await readFile(path + '.saved'));
}

async function afterLookup(path, action, work) {
  let fired = false;
  await intercept(fs.promises, 'lstat', stat => async (...args) => {
    const value = await stat(...args);
    if (args[0] === path && !fired) { fired = true; await action(); }
    return value;
  }, work);
  assert.ok(fired);
}

for (const create of [false, true]) for (const kind of ['move', 'replace', 'link']) {
  test('RF2e lock after lookup ' + kind + ' create=' + create, async t => {
    const root = await directory(t), path = join(root, 'writer.sqlite'), lock = new LocalLock();
    if (!create) await writeFile(path, '');
    try {
      await afterLookup(path, () => change(path, kind), () => assert.rejects(lock.acquire(path, create), storage));
      if (kind === 'move') await assert.rejects(lstat(path), { code: 'ENOENT' });
      if (kind === 'link') await unlink(path + '.other');
      await claim(kind === 'link' ? path : path + '.saved');
      if (kind === 'replace') await claim(path);
    } finally { await lock.close(); }
  });
}

test('RF2e SQLite open cannot recreate a lock lost after the last stat', async t => {
  const root = await directory(t), path = join(root, 'writer.sqlite'), lock = new LocalLock();
  await writeFile(path, '');
  let moved = false;
  try {
    await intercept(fs, 'lstatSync', stat => (...args) => {
      const result = stat(...args);
      if (args[0] === path && !moved) { moved = true; fs.renameSync(path, path + '.saved'); }
      return result;
    }, () => assert.rejects(lock.acquire(path, false), storage));
    assert.ok(moved);
    await assert.rejects(lstat(path), { code: 'ENOENT' });
    await claim(path + '.saved');
  } finally { await lock.close(); }
});

for (const name of ['文件 名#1', 'percent%2Fname', 'literal?mode=memory&cache=shared']) {
  test('RF2e SQLite name remains literal ' + name, { skip: process.platform === 'win32' }, async t => {
    const root = await directory(t), path = join(root, name);
    const owner = new LocalLock(), other = new LocalLock();
    try {
      await owner.acquire(path);
      await assert.rejects(other.acquire(path, false), { code: 'RESUME_INCOMPATIBLE' });
      assert.deepEqual(await readdir(root), [name]);
      assert.equal((await lstat(path)).mode & 0o777, 0o600);
    } finally { await owner.close(); await other.close(); }
    await claim(path);
  });
}

for (const closeError of [true, false]) {
  test('RF2e transaction on a displaced lock closes once, failure=' + closeError, async t => {
    const root = await directory(t), path = join(root, 'writer.sqlite'), lock = new LocalLock();
    t.after(() => lock.close().catch(() => {}));
    let closes = 0;
    await intercept(DatabaseSync.prototype, 'exec', exec => function (sql) {
      const result = exec.call(this, sql);
      if (sql.includes('BEGIN EXCLUSIVE')) fs.renameSync(path, path + '.saved');
      return result;
    }, () => intercept(DatabaseSync.prototype, 'close', close => function () {
      closes++; close.call(this);
      if (closeError) throw new Error('private close');
    }, async () => {
      await assert.rejects(lock.acquire(path), e => {
        assert.equal(e.code, 'STORAGE_ERROR');
        if (closeError) assert.equal(e.cause.errors.length, 2);
        return true;
      });
      if (closeError) await assert.rejects(lock.close(), storage);
      else await lock.close();
    }));
    assert.equal(closes, 1);
    await claim(path + '.saved');
  });
}

for (const name of ['writer.sqlite', 'run.sqlite', 'maintenance.sqlite']) {
  for (const kind of ['move', 'replace', 'link', 'modify', 'stat error']) {
    test('RF2e exclusive creation ' + name + ' ' + kind, async t => {
      const root = await directory(t), store = new RunStore(), folder = join(root, 'runs', store.run_id);
      const path = join(name === 'maintenance.sqlite' ? root : folder, name);
      const peer = join(root, 'other.sqlite'), db = new DatabaseSync(peer);
      try { db.exec('CREATE TABLE unrelated(value TEXT)'); } finally { db.close(); }
      const bytes = await readFile(peer);
      let closed = 0;
      try {
        await intercept(fs.promises, 'open', open => async (...args) => {
          const file = await open(...args);
          if (args[0] !== path) return file;
          const close = file.close.bind(file);
          if (kind === 'stat error') file.stat = () => { throw Object.assign(new Error('private stat'), { code: 'EEXIST' }); };
          file.close = async () => {
            closed++; await close();
            if (kind === 'replace') { await change(path, 'move'); await rename(peer, path); }
            else if (kind === 'modify') await writeFile(path, bytes);
            else if (kind !== 'stat error') await change(path, kind);
          };
          return file;
        }, () => assert.rejects(store.initialize(root, config()), storage));
        assert.equal(closed, 1);
        assert.equal(store.db, undefined);
        if (kind === 'move') await assert.rejects(lstat(path), { code: 'ENOENT' });
        else assert.deepEqual(await readFile(path), ['replace', 'modify'].includes(kind) ? bytes : Buffer.alloc(0));
        if (kind === 'link') assert.equal((await lstat(path)).nlink, 2);
        if (kind === 'replace' || kind === 'move') await claim(path + '.saved');
        if (name !== 'maintenance.sqlite') await claim(join(root, 'maintenance.sqlite'));
        if (name === 'run.sqlite') await claim(join(folder, 'writer.sqlite'));
      } finally { await store.close(); }
    });
  }
}

async function run(t, paused = false) {
  const root = await directory(t), site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
  const events = await Array.fromAsync(collect(request, { data_dir: root, source: source({ respect_robots_txt: false }),
    ...(paused ? { pause_signal: AbortSignal.abort() } : {}) }));
  assert.equal(events.at(-1).type, paused ? 'run_paused' : 'run_finished');
  const id = events[0].run_id, folder = join(root, 'runs', id);
  return { root, id, folder, journal: join(folder, 'run.sqlite'), writer: join(folder, 'writer.sqlite') };
}

for (const method of ['read', 'retentionInfo', 'reopen', 'openForExport']) {
  for (const kind of ['replace', 'link']) {
    test('RF2e journal ' + method + ' ' + kind + ' after lookup', async t => {
      const { root, id, journal, writer } = await run(t, true);
      const store = new RunStore(id), bytes = await readFile(journal);
      const invoke = () => method in RunStore ? RunStore[method](id, root) : store[method](root);
      try {
        await afterLookup(journal, () => change(journal, kind), () => assert.rejects(invoke(), storage));
        assert.equal(store.db, undefined);
        assert.deepEqual(await readFile(journal), bytes);
        await claim(writer);
        if (kind === 'link') await unlink(journal + '.other');
        const events = await Array.fromAsync(resume(id, { data_dir: root }));
        assert.equal(events.at(-1).data.status, 'success');
      } finally { await store.close(); }
    });
  }
}

for (const method of ['read', 'retentionInfo']) {
  test('RF2e snapshot ' + method + ' rejects a moved journal and releases before queued writes', async t => {
    const { root, id, journal } = await run(t);
    let queued;
    await intercept(RunStore.prototype, 'inspect', inspect => function () {
      const state = inspect.call(this);
      fs.renameSync(journal, journal + '.saved');
      queued = Promise.resolve().then(() => {
        const db = new DatabaseSync(journal + '.saved');
        try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK'); }
        finally { db.close(); }
      });
      return state;
    }, () => assert.rejects(RunStore[method](id, root), storage));
    assert.ok(queued);
    await queued;
    await rename(journal + '.saved', journal);
    assert.equal((await readRun(id, { data_dir: root })).status, 'success');
  });
}

for (const name of ['maintenance.sqlite', 'writer.sqlite', 'run.sqlite']) {
  test('RF2e opening rejects late replacement of ' + name, async t => {
    const root = await directory(t), store = new RunStore(), folder = join(root, 'runs', store.run_id);
    const path = join(name === 'maintenance.sqlite' ? root : folder, name);
    let moved = false;
    try {
      await intercept(fs.promises, 'rename', move => async (from, to) => {
        await move(from, to);
        if (to === join(folder, 'state.json')) { await change(path, 'replace'); moved = true; }
      }, () => assert.rejects(store.initialize(root, config()), storage));
      assert.ok(moved);
      assert.equal(store.db, undefined);
      assert.equal(store.records, undefined);
      assert.equal(store.events, undefined);
      await claim(join(root, 'maintenance.sqlite'));
      await claim(join(folder, 'writer.sqlite'));
      if (name !== 'run.sqlite') await claim(path + '.saved');
    } finally { await store.close(); }
  });
}

for (const name of ['writer.sqlite', 'run.sqlite']) {
  test('RF2e transaction rejects replacement of ' + name, async t => {
    const root = await directory(t), store = new RunStore(), folder = join(root, 'runs', store.run_id);
    await store.initialize(root, config());
    try {
      await change(join(folder, name), 'replace');
      assert.throws(() => store.setElapsed(456), storage);
      assert.equal(store.elapsed, 0);
    } finally { await store.close(); }
    await claim(join(folder, 'writer.sqlite'));
  });

  test('RF2e export rolls back after loss of ' + name, async t => {
    const { root, id, folder, writer } = await run(t), dir = join(root, 'exports', id);
    let changed = false;
    await intercept(fs.promises, 'link', link => async (...args) => {
      await link(...args);
      await change(join(folder, name), 'replace');
      changed = true;
    }, () => assert.rejects(exportRun(id, { data_dir: root, format: 'jsonl' }), storage));
    assert.ok(changed);
    assert.deepEqual(await readdir(dir), []);
    await claim(writer);
    assert.equal((await exportRun(id, { data_dir: root, format: 'jsonl' })).records, 1);
  });
}

for (const action of ['open', 'save', 'invalidate', 'prune']) {
  test('RF2e session displaced writer during ' + action, async t => {
    const root = await directory(t), session = new SessionStore();
    const target = { source_id: 'fixture', backend: 'impit', session_ref: 'local' };
    const open = () => session.open(root, validateConfig(source({ session_ref: 'local' })), 'impit', 'fixture');
    const dir = join(root, 'sessions', 'fixture', 'impit', 'local'), path = join(dir, 'state.json');
    const writer = join(dir, 'writer.sqlite');
    await open();
    try {
      session.state = { value: 1 };
      await session.save();
      if (action === 'open' || action === 'prune') await session.close();
      if (action === 'prune') {
        const value = JSON.parse(await readFile(path));
        await writeFile(path, JSON.stringify({ ...value, expires_at: 1 }));
      }
      const bytes = await readFile(path);
      session.state = { value: 2 };
      const work = { open, save: () => session.save(), invalidate: () => session.invalidate(),
        prune: () => pruneLocal({ data_dir: root, target, apply: true }) }[action];
      await afterLookup(path, () => change(writer, 'replace'), () => assert.rejects(work(), storage));
      assert.deepEqual(await readFile(path), bytes);
    } finally { await session.close(); }
    await claim(writer);
    await claim(writer + '.saved');
  });
}

for (const name of ['maintenance.sqlite', 'writer.sqlite']) {
  test('RF2e cleanup stops before staging after loss of ' + name, { skip: process.platform !== 'linux' }, async t => {
    const { root, id, folder, journal, writer } = await run(t);
    const path = join(name === 'maintenance.sqlite' ? root : folder, name);
    const bytes = await readFile(journal);
    const execute = () => executeCleanup({ data_dir: root, run_ids: [id], retain_days: 0 });
    let moved = false;
    await intercept(fs.promises, 'rename', move => async (from, to) => {
      await move(from, to);
      if (!moved && to.endsWith('receipt.json')) { await change(path, 'replace'); moved = true; }
    }, async () => {
      if (name === 'maintenance.sqlite') await assert.rejects(execute(), storage);
      else assert.equal((await execute()).totals.failed, 1);
    });
    assert.ok(moved);
    assert.deepEqual(await readFile(journal), bytes);
    assert.deepEqual(await readdir(join(root, 'cleanup')), []);
    await claim(writer);
    await claim(path + '.saved');
    await rename(path + '.saved', path);
    assert.equal((await execute()).totals.deleted_runs, 1);
  });
}

// Hold the creator's plain descriptor open until a second local caller
// attempts admission. SQLite's in-process conflict check alone cannot tell
// us whether another process is still excluded after that descriptor closes.
function externalWriter(path) {
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK'); }
    catch (error) {
      if (error.errcode !== 5) throw error;
      process.exitCode = 5;
    } finally { db.close(); }
  `, path], { timeout: 10000, encoding: 'utf8' });
  assert.ifError(probe.error);
  assert.ok([0, 5].includes(probe.status), probe.stderr);
  return probe.status;
}

// Keep the Worker alive (and its connection open) across the external probe.
function workerLock() {
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { LocalLock } = await import(workerData);
    const lock = new LocalLock();
    parentPort.on('message', async ([method, ...args]) => {
      try { await lock[method](...args); parentPort.postMessage('acquired'); }
      catch (error) { parentPort.postMessage(error.code); }
    });
  `;
  const worker = new workers.Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
    workerData: new URL('../dist/storage/local-lock.js', import.meta.url).href
  });
  async function call(...args) {
    const reply = once(worker, 'message', { signal: AbortSignal.timeout(10000) });
    worker.postMessage(args);
    const [result] = await reply;
    if (result !== 'acquired') throw Object.assign(new Error('Worker operation failed'), { code: result });
  }
  return {
    acquire: (...args) => call('acquire', ...args),
    release: () => call('close'),
    close: async () => { try { await call('close'); } finally { await worker.terminate(); } }
  };
}

async function exclusion(t, other, create, alias) {
  const root = await directory(t), path = join(root, 'writer.sqlite');
  if (alias) await fs.promises.symlink(root, join(root, 'alias'));
  const otherPath = alias ? join(root, 'alias', 'writer.sqlite') : path;
  const first = new LocalLock(), independent = new LocalLock();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const outcome = p => p.then(() => 'acquired', error => error.code);
  try {
    await intercept(fs.promises, 'open', open => async (...args) => {
      const file = await open(...args);
      if (args[0] === path) {
        const close = file.close.bind(file);
        file.close = async () => { entered.resolve(); await release.promise; await close(); };
      }
      return file;
    }, async () => {
      const creating = outcome(first.acquire(path));
      await Promise.race([entered.promise, creating.then(result => assert.fail('early result: ' + result))]);
      await independent.acquire(join(root, 'other.sqlite'));
      const competing = await outcome(other.acquire(otherPath, create));
      release.resolve();
      const result = await creating;
      assert.equal(externalWriter(path), 5);
      assert.equal(result, 'acquired');
      assert.equal(competing, 'RESUME_INCOMPATIBLE');
      await assert.rejects(other.acquire(otherPath, false), { code: 'RESUME_INCOMPATIBLE' });
      await first.close();
      assert.equal(externalWriter(path), 0);
      await other.acquire(otherPath, false);
      assert.equal(externalWriter(path), 5);
    });
  } finally { release.resolve(); await first.close(); await independent.close(); await other.close(); }
  assert.equal(externalWriter(path), 0);
  await claim(path);
}

for (const mode of ['', 'copy', 'worker']) {
  for (const create of [true, false]) for (const alias of [true, false]) {
    const title = 'RF2e process exclusion after competing create=' + create + ' alias=' + alias;
    test(mode ? title + ' via ' + mode : title, {
      skip: process.platform !== 'linux', timeout: 30000
    }, async t => {
      if (mode === 'worker') return exclusion(t, workerLock(), create, alias);
      if (!mode) return exclusion(t, new LocalLock(), create, alias);
      const other = new (await import('../dist/storage/local-lock.js?copy')).LocalLock();
      await exclusion(t, other, create, alias);
    });
  }
}

for (const files of [1, 2]) {
  test('RF2e eight Workers competing for ' + files + ' lock files',
    { skip: process.platform !== 'linux', timeout: 30000 }, async t => {
      const root = await directory(t), alias = join(root, 'alias');
      await fs.promises.symlink(root, alias);
      const group = Array.from({ length: 8 }, workerLock);
      try {
        for (let round = 0; round < 8; round++) {
          const names = Array.from({ length: files }, (_, i) => '锁 ? %2F#' + i + '-' + Math.floor(round / 2) + '.sqlite');
          const results = await Promise.allSettled(group.map((lock, i) =>
            lock.acquire(join(i % 2 ? root : alias, names[Math.floor(i * files / group.length)]), round % 2 === 0)));
          for (const result of results) if (result.status === 'rejected')
            assert.equal(result.reason.code, 'RESUME_INCOMPATIBLE');
          assert.equal(results.filter(r => r.status === 'fulfilled').length, files);
          for (const name of names) assert.equal(externalWriter(join(root, name)), 5);
          await Promise.all(group.map(lock => lock.release()));
          for (const name of names) assert.equal(externalWriter(join(root, name)), 0);
        }
      } finally { await Promise.all(group.map(lock => lock.close())); }
    });
}

test('RF2e missing shared cache fails before exclusive creation', async t => {
  const path = join(await directory(t), 'writer.sqlite'), lock = new LocalLock();
  await intercept(DatabaseSync.prototype, 'prepare', prepare => function (sql) {
    if (sql.includes('OMIT_SHARED_CACHE')) return { get: () => ({ omitted: 1 }) };
    return prepare.call(this, sql);
  }, () => assert.rejects(lock.acquire(path), storage));
  await lock.close();
  await assert.rejects(lstat(path), { code: 'ENOENT' });
});

test('RF2e reservation disposal failure releases the acquired writer', async t => {
  const path = join(await directory(t), 'writer.sqlite'), lock = new LocalLock();
  let disposed = 0;
  await intercept(DatabaseSync.prototype, Symbol.dispose, dispose => function () {
    dispose.call(this);
    disposed++;
    throw new Error('fixture');
  }, () => assert.rejects(lock.acquire(path), storage));
  assert.equal(disposed, 1);
  await lock.close();
  await claim(path);
});

test('RF2e a missing directory named database is locked is a storage failure', async t => {
  const path = join(await directory(t), 'database is locked', 'writer.sqlite');
  await assert.rejects(claim(path), storage);
});

for (const errcode of [5, 261, 517, 773, 10]) {
  test('RF2e admission classifies SQLite result ' + errcode + ' independently of message text', async t => {
    const path = join(await directory(t), 'writer.sqlite');
    const lock = new LocalLock();
    await intercept(DatabaseSync.prototype, 'exec', exec => function (sql) {
      if (sql.includes('BEGIN EXCLUSIVE'))
        throw Object.assign(new Error(errcode === 10 ? 'database is locked' : 'fixture'), { errcode });
      return exec.call(this, sql);
    }, () => assert.rejects(lock.acquire(path), errcode === 10 ? storage : { code: 'RESUME_INCOMPATIBLE' }));
    await lock.close();
    await claim(path);
  });
}

test('RF2e failed creation releases its reservation for the next caller', async t => {
  const path = join(await directory(t), 'writer.sqlite');
  const first = new LocalLock(), next = new LocalLock();
  await intercept(fs.promises, 'open', () => async () => { throw new Error('fixture open'); },
    () => assert.rejects(first.acquire(path), storage));
  try { await next.acquire(path); }
  finally { await next.close(); }
  await claim(path);
});

// A release may fail after the native handle was actually closed. The
// acquisition reports that failure, and only a fresh owner may try again.
const busy = { code: 'RESUME_INCOMPATIBLE' };
function checkCauses(error, expected) {
  assert.equal(error.code, storage.code);
  assert.deepEqual(error.cause.errors.map(item => item.code), expected);
  for (const item of error.cause.errors) {
    assert.equal(item.name, 'CollectorError');
    assert.ok(!item.message.includes('private fixture'));
  }
  return true;
}

function failDisposal(work, beforeThrow = () => {}) {
  return intercept(DatabaseSync.prototype, Symbol.dispose, dispose => function () {
    dispose.call(this);
    beforeThrow();
    throw Object.assign(new Error('private fixture'), { errcode: 5 });
  }, work);
}

for (const early of [false, true]) for (const blocked of [false, true]) {
  test('RF2e disposal during acquisition early=' + early + ' blocked=' + blocked, async t => {
    const root = await directory(t), path = join(root, 'writer.sqlite'), next = join(root, 'next.sqlite');
    const lock = new LocalLock(), holder = new LocalLock();
    if (blocked) await holder.acquire(path);
    let closing, disposals = 0;
    try {
      await failDisposal(() => assert.rejects(lock.acquire(path), error =>
        checkCauses(error, blocked ? [busy.code, storage.code] : [storage.code])), () => {
        disposals++;
        if (early) closing = lock.close();
      });
      assert.equal(disposals, 1);
      if (early) assert.equal(lock.close(), closing);
      await lock.close();
      assert.throws(() => lock.assertHeld(), storage);
      await assert.rejects(lock.acquire(next), storage);
      await assert.rejects(lstat(next), { code: 'ENOENT' });
      if (blocked) await assert.rejects(claim(path), busy);
    } finally { await lock.close(); await holder.close(); }
    await claim(path);
  });
}

for (const both of [false, true]) {
  test('RF2e failed creation handle blocks reuse with disposal failure=' + both, async t => {
    const path = join(await directory(t), 'writer.sqlite'), lock = new LocalLock();
    let closes = 0;
    const acquire = () => intercept(fs.promises, 'open', open => async (...args) => {
      const file = await open(...args), close = file.close.bind(file);
      file.close = async () => { closes++; await close(); throw Object.assign(new Error('private fixture'), { code: 'EEXIST' }); };
      return file;
    }, () => assert.rejects(lock.acquire(path), error =>
      checkCauses(error, both ? [storage.code, storage.code] : [storage.code])));
    if (both) await failDisposal(acquire);
    else await acquire();
    await lock.close();
    assert.equal(closes, 1);
    try { await assert.rejects(lock.acquire(path, false), storage); }
    finally { await lock.close(); }
    await claim(path);
  });
}

test('RF2e a file error carrying a SQLite number is retryable after clean release', async t => {
  const path = join(await directory(t), 'writer.sqlite'), lock = new LocalLock();
  await intercept(fs.promises, 'open', () => async () => {
    throw Object.assign(new Error('private fixture'), { code: 'EIO', errcode: 5 });
  }, () => assert.rejects(lock.acquire(path), storage));
  try { await lock.acquire(path); }
  finally { await lock.close(); }
  await claim(path);
});

test('RF2e ordinary busy after a clean release permits a new lock generation', async t => {
  const path = join(await directory(t), 'writer.sqlite'), holder = new LocalLock(), lock = new LocalLock();
  try { await holder.acquire(path); await assert.rejects(lock.acquire(path), busy); }
  finally { await holder.close(); }
  try { await lock.acquire(path, false); await assert.rejects(claim(path), busy); }
  finally { await lock.close(); }
});

for (const early of [false, true]) {
  test('RF2e session remembers failed reservation cleanup early=' + early, async t => {
    const root = await directory(t), session = new SessionStore();
    const open = store => store.open(root, validateConfig(source({ session_ref: 'local' })), 'impit', 'fixture');
    let closing;
    await failDisposal(() => assert.rejects(open(session), storage), () => { if (early) closing = session.close(); });
    if (early) assert.equal(session.close(), closing);
    await session.close();
    try { await assert.rejects(open(session), storage); }
    finally { await session.close(); }
    const fresh = new SessionStore();
    try { await open(fresh); }
    finally { await fresh.close(); }
  });
}

for (const apply of [true, false]) for (const invalid of [true, false]) {
  test('RF2e prune reports each close failure once apply=' + apply + ' invalid=' + invalid, async t => {
    const root = await directory(t), dir = join(root, 'sessions', 'fixture', 'impit', 'local');
    const target = { source_id: 'fixture', backend: 'impit', session_ref: 'local' };
    await fs.promises.mkdir(dir, { recursive: true });
    const path = join(dir, 'writer.sqlite');
    await writeFile(path, '');
    if (invalid) await writeFile(join(dir, 'state.json'), '{}');
    let closes = 0;
    await intercept(DatabaseSync.prototype, 'close', close => function () {
      close.call(this); closes++;
      throw new Error('private fixture');
    }, () => assert.rejects(pruneLocal({ data_dir: root, target, apply }), error =>
      checkCauses(error, invalid ? [storage.code, storage.code] : [storage.code])));
    assert.equal(closes, 1);
    await claim(path);
  });
}

for (const blocked of [true, false]) for (const disposal of [true, false]) {
  test('RF2e nested session release blocked=' + blocked + ' disposal=' + disposal, async t => {
    const root = await directory(t), session = new SessionStore();
    const open = store => store.open(root, validateConfig(source({ session_ref: 'local' })), 'impit', 'fixture');
    const path = join(root, 'sessions', 'fixture', 'impit', 'local', 'writer.sqlite');
    const holder = new LocalLock();
    if (blocked) {
      await fs.promises.mkdir(join(root, 'sessions', 'fixture', 'impit', 'local'), { recursive: true });
      await holder.acquire(path);
    }
    let releases = 0;
    const leaves = error => error.cause instanceof AggregateError ? error.cause.errors.flatMap(leaves) : [error];
    const acquire = () => open(session);
    try {
      await intercept(DatabaseSync.prototype, 'close', close => function () {
        close.call(this);
        releases++;
        throw new Error('private fixture');
      }, async () => {
        let failedOpen;
        if (blocked || disposal) {
          await assert.rejects(disposal ? failDisposal(acquire) : acquire(), error => {
            failedOpen = leaves(error);
            assert.equal(error.code, storage.code);
            assert.deepEqual(failedOpen.map(e => e.code), [
              ...(blocked ? [busy.code] : []), ...(disposal ? [storage.code] : []), storage.code
            ]);
            return true;
          });
        } else await acquire();
        const closing = session.close();
        assert.equal(session.close(), closing);
        await assert.rejects(closing, error => {
          const errors = leaves(error);
          assert.deepEqual(errors.map(e => e.code), [storage.code]);
          if (failedOpen) assert.equal(errors[0], failedOpen.at(-1));
          return true;
        });
        assert.equal(releases, 1);
      });
      await assert.rejects(acquire(), storage);
    } finally { await holder.close(); }
    await claim(path);
  });
}

for (const name of ['config.json', 'state.json']) for (const present of [false, true]) {
  test('RF2e writer admission before open ' + name + ' present=' + present, async t => {
    const root = await directory(t);
    if (present) await writeFile(join(root, name), 'keep');
    // The previous implementation resolved the destination relative to cwd.
    const url = new URL('../dist/storage/run-store.js', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { RunStore } from ${JSON.stringify(url)};
      const store = new RunStore();
      try { await store.snapshot(${JSON.stringify(name)}, {}); }
      catch (error) { console.log(error.code); }
      finally { await store.close(); }
    `], { cwd: root, timeout: 15000, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await readdir(root), present ? [name] : []);
    if (present) assert.equal(await readFile(join(root, name), 'utf8'), 'keep');
    assert.equal(result.stdout.trim(), 'STORAGE_ERROR');
  });
}

function rejectCounters(store) {
  let checks = 0;
  assert.throws(() => store.setElapsed(777, true), storage);
  assert.throws(() => store.deferUntil(888), storage);
  assert.throws(() => store.setPace('test', 999), storage);
  assert.throws(() => store.admitNetworkRequest(() => { checks++; }), storage);
  assert.equal(checks, 0);
}

function checkCounters(root, store) {
  const db = new DatabaseSync(join(root, 'runs', store.run_id, 'run.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare("SELECT key,value FROM meta WHERE key IN ('elapsed_ms','network_requests','not_before','run_timeout','pace:test')").all();
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.key, row.value])),
      { elapsed_ms: '0', network_requests: '0', not_before: '0' });
  } finally { db.close(); }
}

for (const stage of ['opening', 'closing', 'draining']) {
  test('RF2e writer admission while ' + stage, async t => {
    const root = await directory(t), store = new RunStore();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    try {
      if (stage !== 'opening') await store.initialize(root, config());
      if (stage === 'closing') {
        const closing = store.close();
        assert.equal(store.close(), closing);
        rejectCounters(store);
        await closing;
      } else {
        await intercept(fs.promises, 'open', open => async (...args) => {
          const file = await open(...args);
          if (String(args[0]).includes('state.json.') && String(args[0]).endsWith('.tmp')) {
            entered.resolve();
            await release.promise;
          }
          return file;
        }, async () => {
          const work = stage === 'opening' ? store.initialize(root, config()) : store.snapshot('state.json', store.inspect());
          const done = stage === 'opening' ? work : assert.rejects(work, storage);
          try {
            await Promise.race([entered.promise, done.then(() => assert.fail('missed snapshot'))]);
            if (stage === 'draining') store.close();
            rejectCounters(store);
          } finally { release.resolve(); await done; }
        });
      }
    } finally { await store.close(); }
    checkCounters(root, store);
    await claim(join(root, 'runs', store.run_id, 'writer.sqlite'));
  });
}

for (const stop of [1, 2]) {
  test('RF2e writer admission close during dispatch check ' + stop, async t => {
    const root = await directory(t), store = new RunStore();
    let checks = 0;
    try {
      await store.initialize(root, config());
      assert.throws(() => store.admitNetworkRequest(() => { if (++checks === stop) store.close(); }), storage);
      assert.equal(checks, stop);
    } finally { await store.close(); }
    checkCounters(root, store);
  });
}

test('RF2e writer admission early repair does not consume a valid recovery', async t => {
  const { root, id } = await run(t, true), store = new RunStore(id);
  try {
    await assert.rejects(store.repairOutputs(), storage);
    await store.reopen(root);
    await store.repairOutputs();
    await store.snapshot('state.json', store.inspect());
  } finally { await store.close(); }
  assert.equal((await readRun(id, { data_dir: root })).lifecycle_state, 'paused');
});

for (const action of ['snapshot', 'repair', 'counters']) {
  test('RF2e writer admission export rejects ' + action, async t => {
    const { root, id, folder } = await run(t), store = new RunStore(id);
    const files = ['state.json', 'config.json', 'events.jsonl', 'records.jsonl'];
    const revisions = () => Promise.all(files.map(async name => (await lstat(join(folder, name), { bigint: true })).ino));
    const before = await revisions();
    try {
      await store.openForExport(root);
      const summary = store.exportSnapshot();
      if (action === 'repair') await assert.rejects(store.repairOutputs(), storage);
      else if (action === 'snapshot') {
        let opened = false;
        await intercept(fs.promises, 'open', open => async (...args) => {
          if (String(args[0]).startsWith(join(folder, 'state.json.'))) opened = true;
          return open(...args);
        }, () => assert.rejects(store.snapshot('state.json', {}), storage));
        assert.equal(opened, false);
      }
      else rejectCounters(store);
      assert.deepEqual(store.exportSnapshot(), summary);
    } finally { await store.close(); }
    assert.deepEqual(await revisions(), before);
  });
}

for (const action of ['event', 'page', 'snapshot', 'counters']) {
  test('RF2e writer admission before repair rejects ' + action, async t => {
    const { root, id } = await run(t, true), store = new RunStore(id);
    try {
      const { config_hash } = await store.reopen(root);
      const before = store.inspect(), progress = { committed: false, derived: 0, onCommitted: () => assert.fail('late commit') };
      const seq = store.seq, [job] = store.pending(1);
      if (action === 'event') {
        await assert.rejects(store.appendEvent({ schema_version: '4', run_id: id, timestamp: new Date().toISOString(),
          seq: seq + 1, type: 'run_resumed', data: { config_hash, epoch: store.epoch, previous_state: 'paused',
            elapsed_ms: store.elapsed } }, progress), storage);
      } else if (action === 'page') {
        await assert.rejects(store.commitPage({ request_id: job.id, page_status: 'success' }, [], undefined, progress), storage);
      } else if (action === 'snapshot') await assert.rejects(store.snapshot('state.json', {}), storage);
      else rejectCounters(store);
      assert.equal(progress.committed, false);
      assert.equal(store.seq, seq);
      assert.deepEqual(store.pending(1), [job]);
      assert.deepEqual(store.inspect(), before);
      await store.repairOutputs();
      await store.snapshot('state.json', before);
    } finally { await store.close(); }
    assert.equal((await readRun(id, { data_dir: root })).lifecycle_state, 'paused');
  });
}

test('RF2e writer admission frozen config cannot be republished', async t => {
  const root = await directory(t), store = new RunStore();
  try {
    await store.initialize(root, config());
    const path = join(root, 'runs', store.run_id, 'config.json'), before = await readFile(path);
    await assert.rejects(store.snapshot('config.json', {}), storage);
    assert.deepEqual(await readFile(path), before);
  } finally { await store.close(); }
});

for (const action of ['config appears', 'writer moves']) {
  test('RF2e writer admission during initial snapshot ' + action, async t => {
    const root = await directory(t), store = new RunStore(), folder = join(root, 'runs', store.run_id);
    const path = join(folder, 'config.json'), writer = join(folder, 'writer.sqlite');
    let injected = false;
    try {
      await intercept(fs.promises, 'open', open => async (...args) => {
        const file = await open(...args);
        if (action === 'config appears' && args[0] === join(folder, 'events.jsonl')) {
          await writeFile(path, 'other');
          injected = true;
        }
        if (action === 'writer moves' && String(args[0]).startsWith(path + '.')) {
          await rename(writer, writer + '.saved');
          injected = true;
        }
        return file;
      }, () => assert.rejects(store.initialize(root, config()), storage));
      assert.ok(injected);
      if (action === 'config appears') assert.equal(await readFile(path, 'utf8'), 'other');
      else { await assert.rejects(lstat(path), { code: 'ENOENT' }); await claim(writer + '.saved'); }
      assert.ok(!(await readdir(folder)).some(name => name.endsWith('.tmp')));
    } finally { await store.close(); }
  });
}

for (const action of ['save', 'invalidate']) for (const stage of ['start', 'lookup']) {
  test('RF2e writer admission session ' + action + ' during ' + stage, async t => {
    const root = await directory(t), store = new SessionStore();
    const settings = validateConfig(source({ session_ref: 'fixture' }));
    const path = join(root, 'sessions', 'fixture', 'impit', 'fixture', 'state.json');
    let early;
    try {
      await intercept(fs.promises, 'lstat', stat => async (...args) => {
        if (stage === 'lookup' && args[0] === path && !early) {
          early = store[action]().then(() => 'accepted', error => error.code);
          await early;
        }
        return stat(...args);
      }, async () => {
        const opening = store.open(root, settings, 'impit', 'fixture');
        if (stage === 'start') early = store[action]().then(() => 'accepted', error => error.code);
        await opening;
      });
      assert.equal(await early, 'STORAGE_ERROR');
      await assert.rejects(lstat(path), { code: 'ENOENT' });
      store.state = { sample: 1 };
      await store.save();
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).state, store.state);
      await store.invalidate();
      await assert.rejects(lstat(path), { code: 'ENOENT' });
    } finally { await store.close(); }
  });
}

function editJournal(path, sql) {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}

for (const action of ['read', 'reopen', 'export']) {
  test('RF2e read boundary moved before first event ' + action, async t => {
    const root = await directory(t), store = new RunStore(), other = new RunStore();
    try {
      await store.initialize(root, config());
      await store.close();
      const original = join(root, 'runs', store.run_id), moved = join(root, 'runs', other.run_id);
      await rename(original, moved);
      const before = await readFile(join(moved, 'run.sqlite'));
      if (action === 'read') await assert.rejects(readRun(other.run_id, { data_dir: root }), storage);
      if (action === 'reopen') await assert.rejects(other.reopen(root), storage);
      if (action === 'export') await assert.rejects(exportRun(other.run_id, { data_dir: root, format: 'json' }), storage);
      assert.deepEqual(await readFile(join(moved, 'run.sqlite')), before);
      await claim(join(moved, 'writer.sqlite'));
      await rename(moved, original);
      assert.equal((await readRun(store.run_id, { data_dir: root })).seq, 0);
    } finally { await store.close(); await other.close(); }
  });
}

for (const legacy of [false, true]) for (const paused of [false, true]) {
  test('RF2e read boundary relocated journal legacy=' + legacy + ' paused=' + paused, async t => {
    const { root, id, journal, folder } = await run(t, paused);
    if (legacy) editJournal(journal, "DELETE FROM meta WHERE key='run_id'");
    const expected = await readRun(id, { data_dir: root });
    const other = new RunStore().run_id, moved = join(root, 'runs', other);
    await rename(folder, moved);
    await assert.rejects(readRun(other, { data_dir: root }), storage);
    await assert.rejects(RunStore.retentionInfo(other, root), storage);
    await rename(moved, folder);
    assert.deepEqual(await readRun(id, { data_dir: root }), expected);
  });
}

const readFaults = {
  'missing start': 'DELETE FROM events WHERE seq=1',
  'wrong start source': "UPDATE events SET json=json_set(json,'$.data.source_id','other') WHERE seq=1",
  'missing finish': 'DELETE FROM events WHERE seq=(SELECT MAX(seq) FROM events)',
  'foreign finish': "UPDATE events SET json=json_set(json,'$.run_id','11111111-1111-4111-8111-111111111111') WHERE seq=(SELECT MAX(seq) FROM events)",
  'wrong finish sequence': "UPDATE events SET json=json_set(json,'$.seq',99) WHERE seq=(SELECT MAX(seq) FROM events)",
  'wrong output': "UPDATE events SET json=json_set(json,'$.data.output.events','other') WHERE seq=(SELECT MAX(seq) FROM events)",
  'changed clock': "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='elapsed_ms'",
  'rewound end': `UPDATE meta SET value='{"lifecycle_state":"running","status":null,"stop_reason":"running","coverage":"unknown","resumable":true,"finished_at":null}' WHERE key='lifecycle'`,
  'mixed status': "UPDATE meta SET value=json_set(value,'$.lifecycle_state','running') WHERE key='lifecycle'",
  'hidden ID': "UPDATE meta SET value=json_set(value,'$.run_id','11111111-1111-4111-8111-111111111111') WHERE key='lifecycle'",
  'wrong journal ID': `INSERT OR REPLACE INTO meta VALUES ('run_id','"11111111-1111-4111-8111-111111111111"')`
};
for (const [fault, sql] of Object.entries(readFaults)) {
  test('RF2e read boundary ' + fault, async t => {
    const { root, id, journal, folder } = await run(t);
    editJournal(journal, sql);
    const files = ['run.sqlite', 'events.jsonl', 'records.jsonl', 'state.json'];
    const contents = () => Promise.all(files.map(name => readFile(join(folder, name))));
    const before = await contents();
    await assert.rejects(readRun(id, { data_dir: root }), storage);
    await assert.rejects(RunStore.retentionInfo(id, root), storage);
    await assert.rejects(exportRun(id, { data_dir: root, format: 'jsonl' }), storage);
    assert.deepEqual(await contents(), before);
  });
}

for (const method of ['read', 'retentionInfo']) for (const fault of ['missing finish', 'changed clock']) {
  test('RF2e read boundary paused ' + method + ' ' + fault, async t => {
    const { root, id, journal } = await run(t, true);
    editJournal(journal, readFaults[fault]);
    let queued;
    await intercept(RunStore.prototype, 'inspect', inspect => function () {
      const result = inspect.call(this);
      queued = Promise.resolve().then(() => editJournal(journal, 'PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK'));
      return result;
    }, () => assert.rejects(RunStore[method](id, root), storage));
    assert.ok(queued);
    await queued;
  });
}

for (const fault of ['foreign envelope', 'unknown type', 'changed sequence', 'second start']) {
  test('RF2e read boundary running ' + fault, async t => {
    const { root, id, journal } = await run(t);
    const change = { 'foreign envelope': "'$.run_id','11111111-1111-4111-8111-111111111111'",
      'unknown type': "'$.type','unknown'", 'changed sequence': "'$.seq',42", 'second start': "'$.type','run_started'" };
    editJournal(journal, readFaults['missing finish'] + ';' + readFaults['rewound end']);
    assert.equal((await readRun(id, { data_dir: root })).lifecycle_state, 'running');
    editJournal(journal, `UPDATE events SET json=json_set(json,${change[fault]}) WHERE seq=(SELECT MAX(seq) FROM events)`);
    await assert.rejects(readRun(id, { data_dir: root }), storage);
    await assert.rejects(RunStore.retentionInfo(id, root), storage);
  });
}

for (const fault of ['none', 'progress', 'missing seed', 'zero sequence']) {
  test('RF2e read boundary legacy empty journal ' + fault, async t => {
    const root = await directory(t), store = new RunStore();
    try { await store.initialize(root, config()); } finally { await store.close(); }
    const journal = join(root, 'runs', store.run_id, 'run.sqlite');
    const change = { none: '', progress: "UPDATE meta SET value='1' WHERE key='network_requests'",
      'missing seed': 'DELETE FROM jobs', 'zero sequence': "INSERT INTO events VALUES (0,'{}')" };
    editJournal(journal, "DELETE FROM meta WHERE key='run_id';" + change[fault]);
    const reading = readRun(store.run_id, { data_dir: root });
    if (fault === 'none') assert.equal((await reading).seq, 0);
    else await assert.rejects(reading, storage);
  });
}

const bindingFaults = {
  'start hash': "UPDATE events SET json=json_set(json,'$.data.config_hash','other') WHERE seq=1",
  'source version': "UPDATE events SET json=json_set(json,'$.data.source_version','other') WHERE seq=1",
  'adapter binding': `UPDATE events SET json=json_set(json,'$.data.source_adapter',json_object(
    'api_version','1','id','other','version','1','sha256','${'a'.repeat(64)}','seeds_hash','${'b'.repeat(64)}')) WHERE seq=1`,
  'frozen source': "UPDATE meta SET value=json_set(value,'$.source.limits.run_timeout_ms',50001) WHERE key='config'",
  'frozen hash': "UPDATE meta SET value=json_set(value,'$.config_hash','other') WHERE key='config'",
  'earlier row': "INSERT INTO events VALUES (0,'{}')"
};

async function rejectSnapshot(root, id, journal, resumable) {
  const before = await readFile(journal), opts = { data_dir: root };
  await assert.rejects(readRun(id, opts), storage);
  await assert.rejects(RunStore.retentionInfo(id, root), storage);
  await assert.rejects(exportRun(id, { ...opts, format: 'json' }), storage);
  if (resumable) {
    const store = new RunStore(id);
    try { await assert.rejects(store.reopen(root), storage); } finally { await store.close(); }
  }
  assert.deepEqual(await readFile(journal), before);
  await claim(join(root, 'runs', id, 'writer.sqlite'));
}

for (const paused of [false, true]) for (const [fault, sql] of Object.entries(bindingFaults)) {
  test('RF2e snapshot binding ' + fault + ' paused=' + paused, async t => {
    const { root, id, journal } = await run(t, paused);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, paused);
  });
}

for (const fault of ['frozen source', 'frozen hash']) {
  test('RF2e snapshot binding before start ' + fault, async t => {
    const root = await directory(t), store = new RunStore();
    try { await store.initialize(root, config()); } finally { await store.close(); }
    const id = store.run_id, journal = join(root, 'runs', id, 'run.sqlite');
    assert.equal((await readRun(id, { data_dir: root })).seq, 0);
    editJournal(journal, bindingFaults[fault]);
    await rejectSnapshot(root, id, journal, true);
  });
}

const tailFaults = {
  'schema': "json_set(json,'$.schema_version','3')",
  'time': "json_set(json,'$.timestamp','bad')",
  'extra field': "json_set(json,'$.other',1)",
  'duplicate ID': `substr(json,1,length(json)-1)||',"run_id":"other"}'`,
  'missing data': "json_remove(json,'$.data')",
  'null data': "json_set(json,'$.data',NULL)",
  'duplicate data': `substr(json,1,length(json)-1)||',"data":{}}'`
};
function cutAfter(journal, type) {
  editJournal(journal, readFaults['rewound end'] + `;
    DELETE FROM events WHERE seq>(SELECT MAX(seq) FROM events WHERE json_extract(json,'$.type')='${type}');
    ${type === 'record_committed' ? 'UPDATE jobs SET reported=0' : ''}`);
}

for (const type of ['record_committed', 'page_result']) for (const [fault, expr] of Object.entries(tailFaults)) {
  test('RF2e snapshot binding ' + type + ' ' + fault, async t => {
    const { root, id, journal } = await run(t);
    cutAfter(journal, type);
    assert.equal((await readRun(id, { data_dir: root })).lifecycle_state, 'running');
    editJournal(journal, `UPDATE events SET json=${expr} WHERE seq=(SELECT MAX(seq) FROM events)`);
    await rejectSnapshot(root, id, journal, true);
  });
}

test('RF2e snapshot binding resumed hash', async t => {
  const { root, id, journal } = await run(t, true);
  const store = new RunStore(id);
  try {
    const { config_hash } = await store.reopen(root);
    await store.repairOutputs();
    await store.appendEvent({ schema_version: '4', run_id: id, timestamp: new Date().toISOString(),
      seq: store.seq + 1, type: 'run_resumed', data: { config_hash, epoch: store.epoch,
        previous_state: 'paused', elapsed_ms: store.elapsed } });
  } finally { await store.close(); }
  await exportRun(id, { data_dir: root, format: 'json' });
  assert.equal((await readRun(id, { data_dir: root })).lifecycle_state, 'running');
  editJournal(journal, "UPDATE events SET json=json_set(json,'$.data.config_hash','other') WHERE seq=(SELECT MAX(seq) FROM events)");
  await rejectSnapshot(root, id, journal, true);
});

test('RF2e snapshot binding legacy start without optional adapter', async t => {
  const { root, id, journal } = await run(t);
  const state = await readRun(id, { data_dir: root });
  editJournal(journal, "DELETE FROM meta WHERE key='run_id'; UPDATE events SET json=json_remove(json,'$.data.source_adapter') WHERE seq=1");
  assert.deepEqual(await readRun(id, { data_dir: root }), state);
  await RunStore.retentionInfo(id, root);
  await exportRun(id, { data_dir: root, format: 'json' });
});

for (const version of ['s3.1', 's3.2', 's4.0']) {
  test('RF2e snapshot binding pre-adapter digest ' + version, async t => {
    const { root, id, journal } = await run(t);
    const expected = await readRun(id, { data_dir: root });
    const db = new DatabaseSync(journal);
    try {
      const frozen = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='config'").get().value);
      delete frozen.source_adapter;
      frozen.config_hash = hash({ source: frozen.source, request: frozen.request });
      db.prepare("UPDATE meta SET value=? WHERE key='config'").run(JSON.stringify(frozen));
      db.prepare(`UPDATE events SET json=json_set(json_remove(json,'$.data.source_adapter'),
        '$.data.config_hash',?,'$.data.adapter_version',?) WHERE seq=1`).run(frozen.config_hash, version);
      db.exec("DELETE FROM meta WHERE key='run_id'");
    } finally { db.close(); }
    if (version === 's4.0') return rejectSnapshot(root, id, journal, false);
    assert.deepEqual(await readRun(id, { data_dir: root }), expected);
    await RunStore.retentionInfo(id, root);
    await exportRun(id, { data_dir: root, format: 'json' });
    editJournal(journal, bindingFaults['frozen source']);
    await rejectSnapshot(root, id, journal, false);
  });
}

async function freshQueue(t) {
  const root = await directory(t), store = new RunStore(), frozen = config();
  const first = frozen.request.seed_urls[0];
  frozen.request.seed_urls.push(first, first + '/second');
  const { source, request, source_adapter } = frozen;
  frozen.config_hash = hash({ source, request, source_adapter });
  try { await store.initialize(root, frozen); } finally { await store.close(); }
  const id = store.run_id, state = await readRun(id, { data_dir: root });
  assert.equal(state.counts.requested_pages, 3);
  assert.equal(state.counts.pending_pages, 2);
  return { root, id, journal: join(root, 'runs', id, 'run.sqlite') };
}

const queueFaults = {
  'wrong seed': "UPDATE jobs SET url='http://127.0.0.1/wrong' WHERE position=0",
  'position gap': 'UPDATE jobs SET position=position+1',
  'wrong chain': "UPDATE jobs SET pagination_chain='[]'",
  'premature delivery': 'UPDATE jobs SET reported=1',
  'premature backend': "UPDATE jobs SET backend='impit'",
  'empty attempt': "UPDATE jobs SET last_attempt=''",
  'null attempt': "UPDATE jobs SET last_attempt='null'",
  'empty result': "UPDATE jobs SET result=''",
  'null result': "UPDATE jobs SET result='null'"
};
for (const phase of ['empty', 'paused']) for (const [fault, sql] of Object.entries(queueFaults)) {
  test('RF2e queue snapshot ' + phase + ' ' + fault, async t => {
    const { root, id, journal } = phase === 'empty' ? await freshQueue(t) : await run(t, true);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, true);
  });
}

test('RF2e queue snapshot reordered distinct seeds', async t => {
  const { root, id, journal } = await freshQueue(t);
  editJournal(journal, 'UPDATE jobs SET position=1-position');
  await rejectSnapshot(root, id, journal, true);
});

const committedFaults = {
  'foreign page': "UPDATE jobs SET result=json_set(result,'$.request_id','other')",
  'page depth': "UPDATE jobs SET result=json_set(result,'$.depth',1)",
  'page attempts': "UPDATE jobs SET result=json_set(result,'$.attempt_count',2)",
  'backend mismatch': "UPDATE jobs SET result=json_set(result,'$.backend','chromium')",
  'foreign attempt': "UPDATE jobs SET last_attempt=json_set(last_attempt,'$.run_id','11111111-1111-4111-8111-111111111111')",
  'future attempt': "UPDATE jobs SET last_attempt=json_set(last_attempt,'$.seq',99)",
  'missing attempt': 'UPDATE jobs SET last_attempt=NULL',
  'missing page': 'UPDATE jobs SET result=NULL',
  'undelivered page': 'UPDATE jobs SET reported=0',
  'invalid delivery': 'UPDATE jobs SET reported=2'
};
for (const [fault, sql] of Object.entries(committedFaults)) {
  test('RF2e queue snapshot completed ' + fault, async t => {
    const { root, id, journal } = await run(t);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, false);
  });
}

const runningFaults = {
  'hidden identity': "UPDATE meta SET value=json_set(value,'$.run_id','other') WHERE key='lifecycle'",
  'invented errors': "UPDATE meta SET value=json_set(value,'$.errors',json_object('TIMEOUT',4)) WHERE key='lifecycle'",
  'unknown status': "UPDATE jobs SET status='other'",
  'page mismatch': "UPDATE events SET json=json_set(json,'$.data.url','other') WHERE seq=(SELECT MAX(seq) FROM events)",
  'missing delivery': 'UPDATE jobs SET reported=0'
};
for (const [fault, sql] of Object.entries(runningFaults)) {
  test('RF2e queue snapshot running ' + fault, async t => {
    const { root, id, journal } = await run(t);
    cutAfter(journal, 'page_result');
    assert.equal((await readRun(id, { data_dir: root })).counts.succeeded_pages, 1);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, true);
  });
}

for (const type of ['attempt_started', 'attempt_result']) {
  test('RF2e queue snapshot interrupted ' + type, async t => {
    const { root, id, journal } = await run(t);
    cutAfter(journal, type);
    editJournal(journal, `DELETE FROM records; DELETE FROM sqlite_sequence WHERE name='records';
      UPDATE jobs SET result=NULL, reported=0, status='pending'${type === 'attempt_started' ? ', last_attempt=NULL' : ''}`);
    const opts = { data_dir: root };
    assert.equal((await readRun(id, opts)).counts.pending_pages, 1);
    await exportRun(id, { ...opts, format: 'json' });
    const field = type === 'attempt_started' ? 'attempt_count' : 'duration_ms';
    editJournal(journal, `UPDATE events SET json=json_set(json,'$.data.${field}',json_extract(json,'$.data.${field}')+1)
      WHERE seq=(SELECT MAX(seq) FROM events)`);
    await rejectSnapshot(root, id, journal, true);
  });
}

test('RF2e queue snapshot committed page waiting for delivery', async t => {
  const { root, id, journal } = await run(t);
  cutAfter(journal, 'attempt_result');
  editJournal(journal, 'UPDATE jobs SET reported=0; UPDATE records SET acknowledged=0');
  const state = await readRun(id, { data_dir: root });
  assert.equal(state.counts.succeeded_pages, 1);
  assert.equal(state.counts.records, 1);
  const replayed = await Array.fromAsync(resume(id, { data_dir: root }));
  assert.deepEqual(replayed.map(e => e.type), ['run_resumed', 'record_committed', 'page_result', 'run_finished']);
  assert.equal(replayed.at(-1).data.status, 'success');
});

for (const [fault, sql] of [['already reported', 'UPDATE jobs SET reported=1'], ['no records', 'DELETE FROM records']]) {
  test('RF2e queue snapshot record tail ' + fault, async t => {
    const { root, id, journal } = await run(t);
    cutAfter(journal, 'record_committed');
    const state = await readRun(id, { data_dir: root });
    assert.equal(state.counts.records, 1);
    await exportRun(id, { data_dir: root, format: 'json' });
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, true);
  });
}

async function deliveryRun(t, phase) {
  const root = await directory(t), site = await fixture();
  t.after(() => site.close());
  const target = source({ respect_robots_txt: false });
  target.extraction.item_selector = 'article';
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/items'] };
  const events = await Array.fromAsync(collect(request, { data_dir: root, source: target }));
  const id = events[0].run_id, journal = join(root, 'runs', id, 'run.sqlite');
  const records = events.filter(e => e.type === 'record_committed');
  assert.equal(records.length, 2);
  if (phase === 'page') cutAfter(journal, 'page_result');
  if (phase === 'before') {
    cutAfter(journal, 'attempt_result');
    editJournal(journal, 'UPDATE jobs SET reported=0; UPDATE records SET acknowledged=0');
  }
  if (phase === 'first' || phase === 'last') {
    cutAfter(journal, 'record_committed');
    if (phase === 'first') editJournal(journal, `DELETE FROM events WHERE seq>${records[0].seq};
      UPDATE records SET acknowledged=0 WHERE id=2`);
  }
  return { root, id, journal, site, records };
}

for (const [phase, delivered] of [['before', 0], ['first', 1], ['last', 2], ['page', 2]]) {
  test('RF2e record snapshot resume after ' + phase, async t => {
    const { root, id, journal, site, records } = await deliveryRun(t, phase);
    if (phase === 'first') editJournal(journal, 'DROP INDEX IF EXISTS pending_records');
    const opts = { data_dir: root }, hits = site.hits.length;
    assert.equal((await readRun(id, opts)).counts.records, 2);
    await RunStore.retentionInfo(id, root);
    await exportRun(id, { ...opts, format: 'json' });
    const replay = await Array.fromAsync(resume(id, opts));
    assert.deepEqual(replay.filter(e => e.type === 'record_committed').map(e => e.data),
      records.slice(delivered).map(e => e.data));
    assert.equal(replay.filter(e => e.type === 'page_result').length, phase === 'page' ? 0 : 1);
    assert.equal(replay.at(-1).data.status, 'success');
    assert.equal(site.hits.length, hits);
    await exportRun(id, { ...opts, format: 'json' });
  });
}

const deliveryFaults = {
  'late pending': 'UPDATE records SET acknowledged=0 WHERE id=2',
  'missing first': 'UPDATE records SET id=0 WHERE id=1',
  'id gap': 'UPDATE records SET id=3 WHERE id=2',
  'high water': "UPDATE sqlite_sequence SET seq=3 WHERE name='records'",
  'missing sequence': "DELETE FROM sqlite_sequence WHERE name='records'",
  'understated page': "UPDATE jobs SET result=json_set(result,'$.record_count',1)",
  'overstated page': "UPDATE jobs SET result=json_set(result,'$.record_count',3)"
};
for (const phase of ['completed', 'page']) for (const [fault, sql] of Object.entries(deliveryFaults)) {
  test('RF2e record snapshot ' + phase + ' ' + fault, async t => {
    const { root, id, journal } = await deliveryRun(t, phase);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, true);
  });
}

function changeDelivery(field, value) {
  return `UPDATE events SET json=json_set(json,'$.data.${field}',${value}) WHERE seq=(SELECT MAX(seq) FROM events);
    UPDATE records SET json=json_set(json,'$.${field}',${value}) WHERE id=1`;
}
const firstDeliveryFaults = {
  'invalid flag': 'UPDATE records SET acknowledged=7 WHERE id=2',
  'early acknowledgement': 'UPDATE records SET acknowledged=1 WHERE id=2',
  'lost acknowledgement': 'UPDATE records SET acknowledged=0 WHERE id=1',
  'out of order': 'DROP INDEX IF EXISTS pending_records; UPDATE records SET acknowledged=1-acknowledged',
  'foreign run': changeDelivery('run_id', "'11111111-1111-4111-8111-111111111111'"),
  'foreign source': changeDelivery('source_id', "'other'"),
  'foreign page': changeDelivery('url', "'http://127.0.0.1/other'"),
  'invalid timestamp': changeDelivery('collected_at', "'bad'"),
  'key column': 'UPDATE records SET record_key=lower(hex(zeroblob(32))) WHERE id=1',
  'hash column': 'UPDATE records SET content_hash=lower(hex(zeroblob(32))) WHERE id=1',
  'different time': "UPDATE records SET json=json_set(json,'$.collected_at','2001-01-01T00:00:00.000Z') WHERE id=1",
  'different identity': "UPDATE records SET json=json_set(json,'$.source_record_id','other') WHERE id=1",
  'wrong record': `UPDATE events SET json=json_set(json,'$.data',json((SELECT json FROM records WHERE id=2)))
    WHERE seq=(SELECT MAX(seq) FROM events)`,
  'missing payload': "UPDATE events SET json=json_remove(json,'$.data.payload') WHERE seq=(SELECT MAX(seq) FROM events)",
  'array payload': "UPDATE records SET json=json_set(json,'$.payload',json_array()) WHERE id=1",
  'duplicate key': `UPDATE records SET json=substr(json,1,length(json)-1)||',"record_key":"other"}' WHERE id=1`
};
for (const [fault, sql] of Object.entries(firstDeliveryFaults)) {
  test('RF2e record snapshot first ' + fault, async t => {
    const { root, id, journal } = await deliveryRun(t, 'first');
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, true);
  });
}

for (const [fault, where] of [['early first', 'id=1'], ['early last', 'id=2'], ['early both', '1']]) {
  test('RF2e record snapshot before ' + fault, async t => {
    const { root, id, journal } = await deliveryRun(t, 'before');
    editJournal(journal, 'UPDATE records SET acknowledged=1 WHERE ' + where);
    await rejectSnapshot(root, id, journal, true);
  });
}

test('RF2e record snapshot reuse on redirected page', async t => {
  const root = await directory(t), site = await fixture();
  t.after(() => site.close());
  const opts = { data_dir: root };
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok', site.base + '/redirect'] };
  const events = await Array.fromAsync(collect(request, { ...opts, source: source({ respect_robots_txt: false }) }));
  assert.deepEqual(events.filter(e => e.type === 'page_result').map(e => e.data.record_count), [1, 1]);
  assert.equal(events.at(-1).data.counts.records, 1);
  const id = events[0].run_id, journal = join(root, 'runs', id, 'run.sqlite'), hits = site.hits.length;
  cutAfter(journal, 'attempt_result');
  editJournal(journal, 'UPDATE jobs SET reported=0 WHERE position=1');
  assert.equal((await readRun(id, opts)).counts.records, 1);
  await exportRun(id, { ...opts, format: 'json' });
  const replay = await Array.fromAsync(resume(id, opts));
  assert.deepEqual(replay.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
  assert.equal(replay.at(-1).data.status, 'success');
  assert.equal(site.hits.length, hits);
});

function changeEnding(field, value) {
  return `UPDATE meta SET value=json_set(value,'$.${field}',${value}) WHERE key='lifecycle';
    UPDATE events SET json=json_set(json,'$.data.${field}',${value}) WHERE seq=(SELECT MAX(seq) FROM events)`;
}

const clockFaults = {
  'missing anchor': "DELETE FROM meta WHERE key='paused_at'",
  'null anchor': "UPDATE meta SET value='null' WHERE key='paused_at'",
  'shifted anchor': "UPDATE meta SET value='1' WHERE key='paused_at'",
  'timeout before limit': "INSERT INTO meta VALUES('run_timeout','true')",
  'false timeout': "INSERT INTO meta VALUES('run_timeout','false')",
  'over limit': "UPDATE meta SET value='10001' WHERE key='elapsed_ms';" + changeEnding('elapsed_ms', 10001),
  'invented reason': changeEnding('stop_reason', "'other'"),
  'invented coverage': changeEnding('coverage', "'capped'")
};
for (const paused of [true, false]) for (const [fault, sql] of Object.entries(clockFaults)) {
  test('RF2e clock snapshot ' + (paused ? 'paused ' : 'completed ') + fault, async t => {
    const { root, id, journal } = await run(t, paused);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, paused);
  });
}

test('RF2e clock snapshot rounding to limit preserves success', async t => {
  const { root, id, journal } = await run(t);
  const limit = source().limits.run_timeout_ms, opts = { data_dir: root };
  editJournal(journal, `UPDATE meta SET value='${limit}' WHERE key='elapsed_ms';` + changeEnding('elapsed_ms', limit));
  assert.equal((await readRun(id, opts)).status, 'success');
  await exportRun(id, { ...opts, format: 'json' });
  editJournal(journal, "INSERT INTO meta VALUES('run_timeout','true')");
  await rejectSnapshot(root, id, journal, false);
});

async function repeatedCooldown(t) {
  const root = await directory(t), site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/status/429'] };
  const opts = { data_dir: root };
  const events = await Array.fromAsync(collect(request, { ...opts, source: source({ respect_robots_txt: false }) }));
  const id = events[0].run_id, journal = join(root, 'runs', id, 'run.sqlite');
  for (let i = 0; i < 2; i++) {
    const replay = await Array.fromAsync(resume(id, opts));
    assert.deepEqual(replay.map(e => e.type), ['run_paused']);
    assert.deepEqual(await readRun(id, opts), replay[0].data);
  }
  await exportRun(id, { ...opts, format: 'json' });
  assert.equal(site.hits.length, 1);
  return { root, id, journal };
}

const cooldownFaults = {
  'shifted start': "UPDATE meta SET value='42' WHERE key='paused_at'",
  'earlier deadline': "json_set(json,'$.data.not_before',NULL)",
  'earlier elapsed': "json_set(json,'$.data.elapsed_ms',json_extract(json,'$.data.elapsed_ms')+1)",
  'earlier requests': "json_set(json,'$.data.counts.network_requests',7)",
  'earlier pause credit': "json_set(json,'$.data.paused_ms',42)",
  'earlier identity': "json_set(json,'$.data.run_id','11111111-1111-4111-8111-111111111111')",
  'lost deadline': "UPDATE meta SET value='0' WHERE key='not_before';" + changeEnding('not_before', 'NULL')
};
for (const [fault, sql] of Object.entries(cooldownFaults)) {
  test('RF2e clock snapshot repeated ' + fault, async t => {
    const { root, id, journal } = await repeatedCooldown(t);
    editJournal(journal, sql.startsWith('UPDATE') ? sql :
      `UPDATE events SET json=${sql} WHERE seq=(SELECT MAX(seq)-1 FROM events)`);
    await rejectSnapshot(root, id, journal, true);
  });
}

async function afterResume(t, offset) {
  const result = await run(t, true);
  const { root, id, journal } = result;
  const db = new DatabaseSync(journal, { readOnly: true });
  let start;
  try { start = Number(db.prepare("SELECT value FROM meta WHERE key='paused_at'").get().value); }
  finally { db.close(); }
  const store = new RunStore(id);
  try {
    const { config_hash } = await store.reopen(root);
    await store.repairOutputs();
    await store.appendEvent({ schema_version: '4', run_id: id, timestamp: new Date(start + offset).toISOString(),
      seq: store.seq + 1, type: 'run_resumed', data: { config_hash, epoch: store.epoch,
        previous_state: 'paused', elapsed_ms: store.elapsed } });
  } finally { await store.close(); }
  assert.equal((await readRun(id, { data_dir: root })).paused_ms, Math.max(0, offset));
  await exportRun(id, { data_dir: root, format: 'json' });
  return result;
}

for (const offset of [-500, 0, 500]) {
  test('RF2e clock snapshot resume offset ' + offset, async t => {
    const { root, id, journal } = await afterResume(t, offset);
    editJournal(journal, "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='paused_ms'");
    await rejectSnapshot(root, id, journal, true);
  });
}
const resumedClockFaults = {
  'missing reset': "DELETE FROM meta WHERE key='paused_at'",
  'null reset': "UPDATE meta SET value='null' WHERE key='paused_at'",
  'previous state': "UPDATE events SET json=json_set(json,'$.data.previous_state','running') WHERE seq=3",
  'future elapsed': "UPDATE events SET json=json_set(json,'$.data.elapsed_ms',1) WHERE seq=3",
  'changed elapsed': `UPDATE events SET json=json_set(json,'$.data.elapsed_ms',1) WHERE seq=3;
    UPDATE meta SET value='1' WHERE key='elapsed_ms'`,
  'missing pause': 'DELETE FROM events WHERE seq=2'
};
for (const [fault, sql] of Object.entries(resumedClockFaults)) {
  test('RF2e clock snapshot resumed ' + fault, async t => {
    const { root, id, journal } = await afterResume(t, 500);
    editJournal(journal, sql);
    await rejectSnapshot(root, id, journal, true);
  });
}

// Exercise the real timeout warning transaction at a 429 boundary, then
// observe it before the pause, after it, and after a second early resume.
async function warningCheckpoint(t, stage) {
  const root = await directory(t), site = await fixture(), opts = { data_dir: root };
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/status/429'] };
  const events = await intercept(TimeBudget.prototype, 'finish', finish => function () {
    finish.call(this);
    this.store.setElapsed(this.limit, true);
    this.control.abort(new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Deadline reached'));
  }, () => Array.fromAsync(collect(request, { ...opts, source: source({ respect_robots_txt: false }) })));
  assert.equal(events.at(-2).type, 'warning');
  assert.equal(events.at(-1).type, 'run_paused');
  const id = events[0].run_id, journal = join(root, 'runs', id, 'run.sqlite');
  if (stage === 'running') {
    cutAfter(journal, 'warning');
    editJournal(journal, "UPDATE meta SET value='0' WHERE key='paused_at'");
  }
  if (stage === 'repeated' || stage === 'cancelled') {
    const extra = stage === 'cancelled' ? { signal: AbortSignal.abort() } : {};
    const replay = await Array.fromAsync(resume(id, { ...opts, ...extra }));
    assert.deepEqual(replay.map(e => e.type), [stage === 'cancelled' ? 'run_finished' : 'run_paused']);
  }
  const state = await readRun(id, opts);
  assert.equal(state.lifecycle_state, stage === 'repeated' ? 'paused' : stage);
  assert.deepEqual(state.errors, { BUDGET_EXCEEDED: 1 });
  assert.deepEqual((await RunStore.retentionInfo(id, root)).state, state);
  await exportRun(id, { ...opts, format: 'json' });
  assert.equal(site.hits.length, 1);
  return { root, id, journal };
}

test('RF2e warning snapshot terminal resume keeps its error code', async t => {
  const { root, id, journal } = await warningCheckpoint(t, 'cancelled');
  editJournal(journal, "UPDATE events SET json=json_set(json,'$.data.backend','impit') WHERE json_extract(json,'$.type')='warning'");
  const bytes = await readFile(journal);
  await assert.rejects(Array.fromAsync(resume(id, { data_dir: root })), { code: 'RESUME_INCOMPATIBLE' });
  assert.deepEqual(await readFile(journal), bytes);
  await claim(join(root, 'runs', id, 'writer.sqlite'));
});

const badWarnings = {
  backend: "json_set(json,'$.data.backend','impit')",
  attempt: "json_set(json,'$.data.attempt_count',1)",
  duplicate: null,
};
for (const stage of ['running', 'paused', 'repeated', 'cancelled']) {
  for (const [fault, expr] of Object.entries(badWarnings)) {
    test('RF2e warning snapshot ' + stage + ' ' + fault, async t => {
      const { root, id, journal } = await warningCheckpoint(t, stage);
      const warning = "json_extract(json,'$.type')='warning'";
      // Keep every attempt and renumber only the events after the warning.
      editJournal(journal, expr ? `UPDATE events SET json=${expr} WHERE ${warning}` :
        `UPDATE events SET seq=-seq WHERE seq>(SELECT seq FROM events WHERE ${warning});
         UPDATE events SET seq=1-seq, json=json_set(json,'$.seq',1-seq,'$.data.seq',1-seq) WHERE seq<0;
         INSERT INTO events SELECT seq+1,json_set(json,'$.seq',seq+1) FROM events WHERE ${warning};
         UPDATE meta SET value=json_set(value,'$.seq',(SELECT MAX(seq) FROM events))
         WHERE key='lifecycle' AND json_extract(value,'$.seq') IS NOT NULL`);
      await rejectSnapshot(root, id, journal, stage !== 'cancelled');
    });
  }
}

for (const [fault, field, value] of [
  ['non-runtime timeout', 'stage', 'batch'], ['pause', 'code', 'PAUSED'],
  ['cancel', 'code', 'CANCELLED'], ['storage', 'code', 'STORAGE_ERROR']
]) {
  test('RF2e warning snapshot running ' + fault, async t => {
    const { root, id, journal } = await warningCheckpoint(t, 'running');
    editJournal(journal, `${field === 'code' ? "DELETE FROM meta WHERE key='run_timeout';" : ''}
      UPDATE events SET json=json_set(json,'$.data.${field}','${value}') WHERE json_extract(json,'$.type')='warning'`);
    await rejectSnapshot(root, id, journal, true);
  });
}

for (const [fault, errors] of [
  ['invented', { TIMEOUT: 1 }], ['zero', { HTTP_ERROR: 0 }], ['negative', { NETWORK_ERROR: -1 }],
  ['unknown', { other: 1 }], ['many', { TIMEOUT: 1, HTTP_ERROR: 2 }]
]) {
  test('RF2e warning snapshot paused ' + fault, async t => {
    const { root, id, journal } = await run(t, true);
    editJournal(journal, changeEnding('errors', `json('${JSON.stringify(errors)}')`));
    await rejectSnapshot(root, id, journal, true);
  });
}

for (const stage of ['running', 'failed']) {
  test('RF2e warning snapshot ' + stage + ' page collision', async t => {
    const root = await directory(t), site = await fixture(), opts = { data_dir: root };
    t.after(() => site.close());
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/status/404'] };
    const events = await Array.fromAsync(collect(request, { ...opts, source: source({ respect_robots_txt: false }) }));
    const end = events.at(-1), id = end.run_id, journal = join(root, 'runs', id, 'run.sqlite');
    const { code } = events.at(-2).data.error;
    assert.deepEqual(end.data.errors, { [code]: 1 });
    await exportRun(id, { ...opts, format: 'json' });
    const db = new DatabaseSync(journal);
    try {
      const warning = { ...end, type: 'warning', data: new CollectorError(code, 'runtime', 'Page failed').toJSON() };
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(warning), end.seq);
      if (stage === 'running') db.exec(readFaults['rewound end']);
      else {
        end.data.stop_reason = code;
        end.data.seq = ++end.seq;
        db.prepare('INSERT INTO events(seq,json) VALUES(?,?)').run(end.seq, JSON.stringify(end));
        db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(end.data));
      }
    } finally { db.close(); }
    await rejectSnapshot(root, id, journal, stage === 'running');
  });
}

// An immediate resume has not delivered another event. The pause still
// describes the preceding invocation, including that invocation's warning.
const previousPauseFaults = {
  'invented warning': "'$.data.errors.TIMEOUT',1",
  'requested pages': "'$.data.counts.requested_pages',2",
  'unique pages': "'$.data.counts.unique_pages',2",
  'failed pages': "'$.data.counts.failed_pages',1,'$.data.counts.pending_pages',0",
  'successful pages': "'$.data.counts.succeeded_pages',1,'$.data.counts.pending_pages',0",
  'pending pages': "'$.data.counts.pending_pages',0",
  attempts: "'$.data.counts.attempts',1",
  requests: "'$.data.counts.network_requests',1",
  records: "'$.data.counts.records',1",
  discovery: "'$.data.discovery.duplicates',1",
  output: "'$.data.output.events','other'",
  reason: "'$.data.stop_reason','page_failures'",
  coverage: "'$.data.coverage','complete'",
};
for (const [fault, change] of Object.entries(previousPauseFaults)) {
  test('RF2e previous invocation pause ' + fault, async t => {
    const { root, id, journal } = await afterResume(t, 100);
    editJournal(journal, `UPDATE events SET json=json_set(json,${change}) WHERE seq=2`);
    await rejectSnapshot(root, id, journal, true);
  });
}

for (const [fault, change] of Object.entries(previousPauseFaults).filter(([name]) =>
  ['output', 'reason', 'coverage'].includes(name))) {
  test('RF2e previous invocation early retry ' + fault, async t => {
    const { root, id, journal } = await repeatedCooldown(t);
    editJournal(journal, `UPDATE events SET json=json_set(json,${change}) WHERE seq=(SELECT MAX(seq)-1 FROM events)`);
    await rejectSnapshot(root, id, journal, true);
  });
}

async function resumeCheckpoint(root, id, work) {
  const store = new RunStore(id);
  try {
    const { config_hash } = await store.reopen(root);
    await store.repairOutputs();
    const emit = (type, data) => store.appendEvent({ schema_version: '4', run_id: id, type, data,
      seq: store.seq + 1, timestamp: new Date().toISOString() });
    await work(store, emit, () => emit('run_resumed', { config_hash, epoch: store.epoch,
      previous_state: store.inspect().lifecycle_state, elapsed_ms: store.elapsed }));
  } finally { await store.close(); }
}

for (const stage of ['paused', 'repeated']) {
  test('RF2e previous invocation expires warning ' + stage, async t => {
    const { root, id, journal } = await warningCheckpoint(t, stage);
    await resumeCheckpoint(root, id, async (_, __, restart) => restart());
    const state = await readRun(id, { data_dir: root });
    assert.deepEqual(state.errors, {});
    assert.deepEqual((await RunStore.retentionInfo(id, root)).state, state);
    await exportRun(id, { data_dir: root, format: 'json' });
    editJournal(journal, `UPDATE events SET json=json_set(json,'$.data.errors.TIMEOUT',1)
      WHERE json_extract(json,'$.type')='run_paused'`);
    await rejectSnapshot(root, id, journal, true);
  });
}

async function interruptedFailure(t, delivered, pages = 1) {
  const root = await directory(t), site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture',
    seed_urls: Array.from({ length: pages }, (_, i) => site.base + '/status/404?page=' + i) };
  const events = await Array.fromAsync(collect(request, { data_dir: root, source: source({ respect_robots_txt: false }) }));
  const id = events[0].run_id, journal = join(root, 'runs', id, 'run.sqlite'), page = events.at(-2).data;
  assert.equal(page.error.code, 'HTTP_ERROR');
  cutAfter(journal, delivered ? 'page_result' : 'attempt_result');
  if (!delivered) editJournal(journal, `UPDATE jobs SET status='pending',result=NULL,reported=0 WHERE position=${pages - 1}`);
  return { root, id, journal, page, site };
}

for (const later of [false, true]) {
  test('RF2e previous invocation collision ' + (later ? 'replay' : 'snapshot'), async t => {
    const { root, id, journal, site } = await interruptedFailure(t, true);
    const opts = { data_dir: root };
    await resumeCheckpoint(root, id, async (_, emit, restart) => {
      await emit('warning', new CollectorError('TIMEOUT', 'runtime', 'Interrupted').toJSON());
      await restart();
    });
    if (later) await Array.fromAsync(resume(id, opts));
    assert.deepEqual((await readRun(id, opts)).errors, { HTTP_ERROR: 1 });
    await exportRun(id, { ...opts, format: 'json' });
    editJournal(journal, `UPDATE events SET json=json_set(json,'$.data.code','HTTP_ERROR')
      WHERE json_extract(json,'$.type')='warning'`);
    if (later) {
      // The warning is now inside the history. Full replay still checks it.
      const before = await readFile(journal);
      await assert.rejects(exportRun(id, { ...opts, format: 'json' }), storage);
      await assert.rejects(RunStore.retentionInfo(id, root), storage);
      assert.deepEqual(await readFile(journal), before);
    } else await rejectSnapshot(root, id, journal, true);
    assert.equal(site.hits.length, 1);
  });
}

for (const paused of [false, true]) {
  test('RF2e previous invocation later page paused=' + paused, async t => {
    const { root, id, page, site } = await interruptedFailure(t, false);
    const opts = { data_dir: root };
    await resumeCheckpoint(root, id, async (store, emit, restart) => {
      await emit('warning', new CollectorError('HTTP_ERROR', 'runtime', 'Interrupted').toJSON());
      if (paused) await emit('run_paused', { ...store.inspect(), seq: store.seq + 1,
        lifecycle_state: 'paused', stop_reason: 'caller_paused' });
      await restart();
      // nextBackend can settle a previous failed attempt without another
      // attempt_started. P1 is durable while page_result is still outstanding.
      await store.commitPage(page, []);
    });
    const state = await readRun(id, opts);
    assert.deepEqual(state.errors, { HTTP_ERROR: 1 });
    assert.deepEqual((await RunStore.retentionInfo(id, root)).state, state);
    await exportRun(id, { ...opts, format: 'json' });
    const events = await Array.fromAsync(resume(id, opts));
    assert.deepEqual(events.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
    assert.deepEqual(events.at(-1).data.errors, state.errors);
    assert.equal(site.hits.length, 1);
  });
}

for (const before of [false, true]) {
  test('RF2e previous invocation two pages committed before pause=' + before, async t => {
    const { root, id, page, site } = await interruptedFailure(t, false, 2);
    await resumeCheckpoint(root, id, async (store, emit, restart) => {
      if (before) await store.commitPage(page, []);
      const pause = store.inspect();
      assert.deepEqual(pause.errors, { HTTP_ERROR: before ? 2 : 1 });
      await emit('run_paused', { ...pause, seq: store.seq + 1, lifecycle_state: 'paused', stop_reason: 'caller_paused' });
      await restart();
      if (!before) await store.commitPage(page, []);
    });
    const state = await readRun(id, { data_dir: root });
    assert.deepEqual(state.errors, { HTTP_ERROR: 2 });
    assert.deepEqual((await RunStore.retentionInfo(id, root)).state, state);
    await exportRun(id, { data_dir: root, format: 'json' });
    assert.equal(site.hits.length, 2);
  });
}

test('RF2e previous invocation allows a new network reservation', async t => {
  const { root, id, journal } = await afterResume(t, 100);
  editJournal(journal, "UPDATE meta SET value='1' WHERE key='network_requests'");
  assert.equal((await readRun(id, { data_dir: root })).counts.network_requests, 1);
  await exportRun(id, { data_dir: root, format: 'json' });
});

/** Change both copies so that comparing the last event to its job alone
 * cannot detect an internally inconsistent page or attempt. */
function editOutcome(journal, column, change) {
  const type = column === 'result' ? 'page_result' : 'attempt_result';
  const db = new DatabaseSync(journal);
  try {
    const row = db.prepare('SELECT seq,json FROM events WHERE json_extract(json,\'$.type\')=? ORDER BY seq DESC LIMIT 1').get(type);
    const event = JSON.parse(row.json);
    change(event.data);
    db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), row.seq);
    const copy = column === 'result' ? event.data : event;
    assert.equal(db.prepare(`UPDATE jobs SET ${column}=? WHERE id=?`).run(JSON.stringify(copy), event.data.request_id).changes, 1);
  } finally { db.close(); }
}

const attemptOutcomeFaults = {
  'valid with error': data => { data.outcome = 'valid'; },
  'failed without error': data => { data.error = null; },
  'foreign error backend': data => { data.error.backend = 'chromium'; },
  'foreign error ordinal': data => { data.error.attempt_count++; },
  'unexpected backoff on 404': data => { data.not_before = new Date(Date.now() + 10000).toISOString(); },
  'missing cooldown': data => { data.error.code = 'RATE_LIMITED'; data.not_before = null; },
  'invalid cooldown': data => { data.error.code = 'RATE_LIMITED'; data.not_before = new Date(0).toISOString(); },
};
for (const [fault, change] of Object.entries(attemptOutcomeFaults)) {
  test('RF2e outcome snapshot attempt ' + fault, async t => {
    const { root, id, journal } = await interruptedFailure(t, false);
    editOutcome(journal, 'last_attempt', change);
    await rejectSnapshot(root, id, journal, true);
  });
}

const successOutcomeFaults = {
  'missing URL': page => { page.final_url = null; },
  'missing status': page => { page.http_status = null; },
  'informational status': page => { page.http_status = 199; },
  'redirection status': page => { page.http_status = 300; },
  'false empty': page => { page.validation = 'valid_empty'; },
  'unexpected error': page => { page.error = new CollectorError('HTTP_ERROR', 'test', 'Failure').toJSON(1, 'impit'); },
};
for (const [fault, change] of Object.entries(successOutcomeFaults)) {
  test('RF2e outcome snapshot success ' + fault, async t => {
    const { root, id, journal } = await run(t);
    cutAfter(journal, 'page_result');
    editOutcome(journal, 'result', change);
    await rejectSnapshot(root, id, journal, true);
  });
}

for (const [fault, change] of Object.entries({
  'no error': page => { page.error = null; },
  'foreign error backend': page => { page.error.backend = 'chromium'; },
  'wrong ordinal': page => { page.error.attempt_count++; },
  'valid failed page': page => { page.validation = 'valid'; },
})) {
  test('RF2e outcome snapshot failure ' + fault, async t => {
    const { root, id, journal } = await interruptedFailure(t, true);
    editOutcome(journal, 'result', change);
    await rejectSnapshot(root, id, journal, true);
  });
}

test('RF2e outcome snapshot valid attempt with retry deadline', async t => {
  const { root, id, journal } = await deliveryRun(t, 'before');
  editOutcome(journal, 'last_attempt', data => { data.not_before = new Date().toISOString(); });
  await rejectSnapshot(root, id, journal, true);
});

for (const stage of ['attempt', 'pause', 'warning', 'resumed']) {
  test('RF2e outcome snapshot shortened cooldown at ' + stage, async t => {
    const { root, id, journal } = await repeatedCooldown(t);
    if (stage === 'attempt' || stage === 'warning') {
      cutAfter(journal, 'attempt_result');
      editJournal(journal, "DELETE FROM meta WHERE key='paused_at'");
      if (stage === 'warning') await resumeCheckpoint(root, id, (_, emit) =>
        emit('warning', new CollectorError('TIMEOUT', 'test', 'Stopped').toJSON()));
    }
    if (stage === 'resumed') await resumeCheckpoint(root, id, (_, __, restart) => restart());
    const opts = { data_dir: root };
    const state = await readRun(id, opts);
    assert.equal(state.not_before === null, stage === 'resumed');
    assert.deepEqual((await RunStore.retentionInfo(id, root)).state, state);
    await exportRun(id, { ...opts, format: 'json' });
    const early = new Date(1).toISOString();
    editJournal(journal, `UPDATE events SET json=json_set(json,'$.data.not_before','${early}')
        WHERE json_extract(json,'$.type')='run_paused';
      UPDATE meta SET value=json_set(value,'$.not_before','${early}') WHERE key='lifecycle'
        AND json_extract(value,'$.lifecycle_state')='paused';` +
      (stage === 'resumed' ? '' : "UPDATE meta SET value='1' WHERE key='not_before'"));
    await rejectSnapshot(root, id, journal, true);
  });
}

test('RF2e outcome snapshot retry backoff is local to a failed attempt', async t => {
  const root = await directory(t), site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/status/503'] };
  // Preserve a real request deadline at the same interrupted checkpoint.
  // The last permitted attempt records backoff without waiting for a retry.
  const events = await Array.fromAsync(collect(request, { data_dir: root, source: source({ respect_robots_txt: false,
    limits: { retry_transient_errors: true, retry_base_ms: 60000, max_retry_delay_ms: 60000, max_attempts_per_request: 1 },
  }) }));
  const result = events.find(e => e.type === 'attempt_result').data;
  assert.equal(result.error.code, 'HTTP_ERROR');
  assert.equal(result.error.retryable, true);
  assert.ok(Date.parse(result.not_before) > Date.now());
  const id = events[0].run_id, journal = join(root, 'runs', id, 'run.sqlite');
  cutAfter(journal, 'attempt_result');
  editJournal(journal, "UPDATE jobs SET status='pending',result=NULL,reported=0");
  assert.equal((await readRun(id, { data_dir: root })).not_before, null);
  assert.equal((await RunStore.retentionInfo(id, root)).state.not_before, null);
  await exportRun(id, { data_dir: root, format: 'json' });
});

test('RF2e outcome snapshot earlier attempt and job disagree before repeated pauses', async t => {
  const { root, id, journal } = await repeatedCooldown(t);
  editJournal(journal, `UPDATE events SET json=json_set(json,'$.data.duration_ms',json_extract(json,'$.data.duration_ms')+1)
    WHERE json_extract(json,'$.type')='attempt_result'`);
  await rejectSnapshot(root, id, journal, true);
});

test('RF2e outcome snapshot an extended shared cooldown survives early resume', async t => {
  const { root, id, journal } = await repeatedCooldown(t);
  const opts = { data_dir: root };
  const extended = Date.parse((await readRun(id, opts)).not_before) + 10000;
  cutAfter(journal, 'attempt_result');
  editJournal(journal, "DELETE FROM meta WHERE key='paused_at'");
  await resumeCheckpoint(root, id, store => store.deferUntil(extended));
  const events = await Array.fromAsync(resume(id, opts));
  assert.deepEqual(events.map(e => e.type), ['run_paused']);
  assert.equal(events[0].data.not_before, new Date(extended).toISOString());
  assert.deepEqual(await readRun(id, opts), events[0].data);
  await exportRun(id, { ...opts, format: 'json' });
});

test('RF2e outcome snapshot a resume can reset a cooldown without a pause event', async t => {
  const { root, id, journal } = await repeatedCooldown(t);
  cutAfter(journal, 'attempt_result');
  editJournal(journal, "DELETE FROM meta WHERE key='paused_at'");
  await resumeCheckpoint(root, id, (_, __, restart) => restart());
  assert.equal((await readRun(id, { data_dir: root })).not_before, null);
  assert.equal((await RunStore.retentionInfo(id, root)).state.not_before, null);
  await exportRun(id, { data_dir: root, format: 'json' });
});
