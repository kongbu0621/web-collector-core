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
import { collect, executeCleanup, exportRun, pruneLocal, readRun, resume, validateConfig } from '../dist/index.js';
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
  return { source: validateConfig(source()), config_hash: 'fixture', binding: 'fixture', source_adapter: null,
    request: { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/sample'] } };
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
