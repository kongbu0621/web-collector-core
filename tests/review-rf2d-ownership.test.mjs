import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { chromium } from 'playwright';
import { capabilities, collect, readRun, resume, executeCleanup, planCleanup, validateConfig } from '../dist/index.js';
import { inventory, readReceipt, writeReceipt } from '../dist/storage/cleanup-files.js';
import { RunStore } from '../dist/storage/run-store.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { readBoundedFile } from '../dist/storage/bounded-file.js';
import { syncDirectory, writeAtomicFile } from '../dist/storage/file-resources.js';
import { probeBrowser } from '../dist/core/doctor-probe.js';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { fixture, source } from './fixture.mjs';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'rf2d-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function intercept(name, wrap, operation) {
  const original = fs.promises[name];
  fs.promises[name] = wrap(original);
  syncBuiltinESMExports();
  try { return await operation(); }
  finally { fs.promises[name] = original; syncBuiltinESMExports(); }
}

const missing = () => Object.assign(new Error('private fixture path'), { code: 'ENOENT' });
const storage = error => {
  assert.equal(error.code, 'STORAGE_ERROR');
  assert.doesNotMatch(error.message, /private fixture/);
  return true;
};

async function savedSession(t, expired = false) {
  const root = await directory(t), config = validateConfig(source({ session_ref: 'saved' }));
  const args = [root, config, 'impit', 'fixture'];
  const file = join(root, 'sessions', 'fixture', 'impit', 'saved', 'state.json');
  const initial = new SessionStore();
  await initial.open(...args);
  try {
    assert.deepEqual(initial.state, {});
    initial.state = { marker: 'original' };
    await initial.save();
  } finally { await initial.close(); }
  if (expired) {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...saved, expires_at: 1 }));
  }
  return { file, args, bytes: await readFile(file) };
}

// Only the initial lookup may classify a session as new. After that point even
// ENOENT from an opened handle or the directory sync is an operation failure.
for (const phase of ['open', 'stat', 'read', 'close', 'recheck', 'unlink', 'directory open', 'directory sync']) {
  test('RF2d session ENOENT during ' + phase, async t => {
    const expired = phase === 'unlink' || phase.startsWith('directory');
    if (phase.startsWith('directory') && process.platform === 'win32') return t.skip('No directory fsync');
    const { file, args, bytes } = await savedSession(t, expired);
    const next = new SessionStore();
    let faults = 0, lookups = 0, closes = 0;
    const fail = () => { faults++; throw missing(); };
    const name = phase === 'recheck' ? 'lstat' : phase === 'unlink' ? 'unlink' : 'open';
    await intercept(name, original => async (path, ...rest) => {
      if (name === 'lstat' && path === file && ++lookups === 2) fail();
      if (name === 'unlink' && path === file) fail();
      if (name !== 'open' || path !== (phase.startsWith('directory') ? dirname(file) : file))
        return original(path, ...rest);
      if (phase.endsWith('open')) fail();
      const handle = await original(path, ...rest), close = handle.close.bind(handle);
      handle.close = async () => { closes++; await close(); if (phase === 'close') fail(); };
      if (phase === 'directory sync') handle.sync = fail;
      if (phase === 'stat' || phase === 'read') handle[phase] = fail;
      return handle;
    }, async () => {
      try { await assert.rejects(next.open(...args), storage); }
      finally { await next.close(); }
    });
    assert.equal(faults, 1);
    assert.equal(closes, ['stat', 'read', 'close', 'directory sync'].includes(phase) ? 1 : 0);
    // Failure to acquire the directory now precedes deletion. A failed
    // sync still follows the unlink and cannot bring the file back.
    if (phase === 'directory sync') await assert.rejects(readFile(file), { code: 'ENOENT' });
    else assert.deepEqual(await readFile(file), bytes);
    const reopened = new SessionStore();
    await reopened.open(...args);
    try { assert.deepEqual(reopened.state, expired ? {} : { marker: 'original' }); }
    finally { await reopened.close(); }
  });
}

for (const expired of [false, true]) for (const update of ['replace', 'rewrite']) {
  test('RF2d session ' + update + ' during close, expired=' + expired, async t => {
    const { file, args, bytes } = await savedSession(t, expired);
    const fresh = JSON.stringify({ ...JSON.parse(bytes), expires_at: undefined, state: { marker: 'new' } });
    const next = new SessionStore();
    await intercept('open', open => async (...params) => {
      const handle = await open(...params);
      if (params[0] === file) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          if (update === 'replace') await rename(file, file + '.old');
          await writeFile(file, fresh);
        };
      }
      return handle;
    }, async () => {
      try { await assert.rejects(next.open(...args), storage); }
      finally { await next.close(); }
    });
    assert.equal(await readFile(file, 'utf8'), fresh);
    const reopened = new SessionStore();
    await reopened.open(...args);
    try { assert.deepEqual(reopened.state, { marker: 'new' }); }
    finally { await reopened.close(); }
  });
}

test('RF2d session invalidation distinguishes missing state from a failed unlink', async t => {
  const { args, file, bytes } = await savedSession(t);
  const session = new SessionStore();
  await session.open(...args);
  try {
    await intercept('unlink', unlink => async path => {
      if (path === file) throw missing();
      return unlink(path);
    }, () => assert.rejects(session.invalidate(), storage));
    await session.save();
    assert.deepEqual(await readFile(file), bytes);
  } finally { await session.close(); }
});

// A state read can be consistent yet no longer describe the file that is
// present when the response arrives. Test updates both before and after a save.
for (const operation of ['save', 'invalidate']) {
  for (const change of ['created', 'removed', 'replaced', 'rewritten', 'after save', 'after expiry']) {
    test('RF2d session revision ' + operation + ' with file ' + change, async t => {
      const { args, file, bytes } = await savedSession(t, change === 'after expiry');
      if (change === 'created') await rm(file);
      const session = new SessionStore();
      await session.open(...args);
      try {
        if (change === 'after save') await session.save();
        if (change === 'removed' || change === 'replaced') await rename(file, file + '.prior');
        const fresh = JSON.stringify({ ...JSON.parse(bytes), expires_at: undefined, state: { marker: 'newer file' } });
        if (change !== 'removed') await writeFile(file, fresh);
        session.state = { marker: 'stale' };
        await assert.rejects(session[operation](), storage);
        if (change === 'removed') await assert.rejects(readFile(file), { code: 'ENOENT' });
        else assert.equal(await readFile(file, 'utf8'), fresh);
        assert.ok(!(await readdir(dirname(file))).some(name => name.endsWith('.tmp')));
      } finally { await session.close(); }
    });
  }
}

for (const initial of ['absent', 'present', 'expired']) {
  test('RF2d session revision advances after each publication from ' + initial, async t => {
    const { args, file } = await savedSession(t, initial === 'expired');
    if (initial === 'absent') await rm(file);
    const session = new SessionStore();
    await session.open(...args);
    try {
      for (let i = 1; i <= 3; i++) {
        session.state = { i };
        await session.save();
        assert.deepEqual(JSON.parse(await readFile(file)).state, { i });
      }
      await session.invalidate();
      await session.save();
      await assert.rejects(readFile(file), { code: 'ENOENT' });
    } finally { await session.close(); }
  });
}

test('RF2d session revision invalidation waits for an admitted first publication', async t => {
  const { args, file } = await savedSession(t);
  await rm(file);
  const session = new SessionStore(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  await session.open(...args);
  try {
    await intercept('rename', move => async (from, to) => {
      if (to === file) { entered.resolve(); await release.promise; }
      return move(from, to);
    }, async () => {
      const publishing = session.save();
      await entered.promise;
      let cleared = false;
      const clearing = session.invalidate().then(() => { cleared = true; });
      await tick();
      const early = cleared;
      release.resolve();
      await Promise.all([publishing, clearing]);
      assert.equal(early, false);
    });
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  } finally { release.resolve(); await session.close(); }
});

for (const broken of [false, true]) {
  test('RF2d session revision close joins pending serialization, broken=' + broken, async t => {
    const { args, file } = await savedSession(t);
    const session = new SessionStore(), entered = Promise.withResolvers(), release = Promise.withResolvers();
    await session.open(...args);
    const saving = session.saveHttpCookies({
      async serialize() {
        entered.resolve();
        await release.promise;
        if (broken) throw new Error('private fixture failure');
        return { cookies: [] };
      },
    }).catch(error => error);
    await entered.promise;
    let closed = false;
    const closing = session.close().then(() => { closed = true; });
    await tick();
    const early = closed;
    release.resolve();
    const result = await saving;
    await closing;
    assert.equal(early, false);
    storage(result);
    assert.equal(session.lock, undefined);
    assert.equal(JSON.parse(await readFile(file)).state.marker, 'original');
  });
}

test('RF2d directory sync rejects a regular file', { skip: process.platform === 'win32' }, async t => {
  const root = await directory(t), path = join(root, 'regular');
  await writeFile(path, 'retained');
  await assert.rejects(syncDirectory(path), { code: 'ENOTDIR' });
  assert.equal(await readFile(path, 'utf8'), 'retained');
  await syncDirectory(root);
});

for (const entry of ['collect', 'collectMany']) {
  test('RF2d ' + entry + ' stops before dispatch on session read failure and reopens cleanly', async t => {
    const data_dir = await directory(t), site = await fixture();
    t.after(() => site.close());
    const config = source({ session_ref: 'saved', respect_robots_txt: false });
    const file = join(data_dir, 'sessions', 'fixture', 'impit', 'saved', 'state.json');
    async function run(path) {
      const request = { schema_version: '4', source_id: config.source_id, seed_urls: [site.base + path] };
      if (entry === 'collect') return Array.fromAsync(collect(request, { data_dir, source: config }));
      const { collectMany } = await import('../dist/index.js');
      return Array.fromAsync(collectMany([{ source: config, request }], { data_dir }), row => row.event);
    }
    assert.equal((await run('/set-session')).at(-1).data.status, 'success');
    const before = await readFile(file);
    await intercept('open', open => async (...args) => {
      const handle = await open(...args);
      if (args[0] === file) handle.read = async () => { throw missing(); };
      return handle;
    }, () => assert.rejects(run('/read-http-session'), storage));
    assert.equal(site.hits.length, 1);
    assert.deepEqual(await readFile(file), before);
    const retry = await run('/read-http-session');
    assert.deepEqual(retry.filter(e => e.type === 'record_committed').map(e => e.data.payload.title), ['cookie:yes']);
    assert.equal(site.hits.length, 2);
  });
}

for (const action of ['publish', 'probe', 'replaced', 'persistent']) {
  test('RF2d first handle stat fails during ' + action, async t => {
    const root = await directory(t), temp = join(root, 'owned.tmp'), target = join(root, 'target');
    await writeFile(target, 'previous');
    let stats = 0, closes = 0, writes = 0;
    await intercept('open', open => async (...params) => {
      const file = await open(...params);
      if (params[0] === temp || String(params[0]).includes('.write-probe-')) {
        const stat = file.stat.bind(file), close = file.close.bind(file);
        file.stat = async (...args) => {
          if (++stats === 1 || action === 'persistent') {
            if (action === 'replaced') {
              await rename(temp, temp + '.old');
              await writeFile(temp, 'other');
            }
            throw new Error('private fixture stat');
          }
          return stat(...args);
        };
        file.close = async () => { closes++; await close(); };
      }
      return file;
    }, async () => {
      if (action === 'probe') {
        const result = await capabilities({ data_dir: root });
        assert.deepEqual(result.data_directory, { checked: true, writable: false });
      } else await assert.rejects(writeAtomicFile(temp, target, async () => { writes++; }));
    });
    assert.equal(closes, 1);
    assert.equal(writes, 0);
    assert.equal(await readFile(target, 'utf8'), 'previous');
    if (action === 'replaced') assert.equal(await readFile(temp, 'utf8'), 'other');
    else if (action === 'persistent') assert.equal((await readFile(temp)).length, 0);
    else assert.deepEqual(await readdir(root), ['target']);
  });
}

// Keep the number of retained backing buffers proportional to the data read,
// including when a regular file returns many short reads before EOF.
for (const delta of [-1, 0, 1]) test('RF2d short reads around the byte limit ' + delta, async () => {
  const limit = 65536, bytes = Buffer.alloc(limit + delta, 97), buffers = new Set();
  let pos = 0, closed = 0;
  await intercept('open', () => async () => ({
    stat: async () => ({ isFile: () => true, size: 0 }),
    read: async (buffer, offset, length) => {
      buffers.add(buffer.buffer);
      const bytesRead = bytes.copy(buffer, offset, pos, pos + Math.min(257, length));
      pos += bytesRead;
      return { bytesRead, buffer };
    },
    close: async () => { closed++; },
  }), async () => {
    const pending = readBoundedFile('/fixture', limit);
    if (delta > 0) await assert.rejects(pending, /byte limit/);
    else assert.deepEqual(await pending, bytes);
  });
  assert.equal(pos, bytes.length);
  assert.equal(closed, 1);
  assert.ok(buffers.size <= 2, 'allocated ' + buffers.size + ' buffers');
});

const files = { backend: 'chromium', build: 'chromium-headless', version: 'fixture', executable: '/fixture' };
function diagnostic(t, browser) {
  const calls = [];
  t.mock.method(chromium, 'launch', async () => browser);
  const gate = BrowserRequestGate.prototype, guard = GuardProxy.prototype;
  t.mock.method(gate, 'prepare', async () => {});
  t.mock.method(gate, 'attach', async () => {});
  t.mock.method(gate, 'close', async () => { calls.push('gate'); });
  t.mock.method(guard, 'start', async function () { this.url = 'http://127.0.0.1:1'; });
  t.mock.method(guard, 'close', async () => { calls.push('proxy'); });
  return calls;
}

for (const broken of [false, true]) test('RF2d doctor launch rollback, close failure=' + broken, async t => {
  const calls = diagnostic(t, {
    version: () => 'different',
    async close() { calls.push('browser'); if (broken) throw new Error('private fixture path'); },
  });
  assert.deepEqual(await probeBrowser(files), { verified: false, cleanup_failed: broken });
  assert.deepEqual(calls, ['browser', 'gate', 'proxy']);
});

test('RF2d doctor completed binding keeps its own navigation window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let binding, gate;
  const page = {
    async goto(url) {
      t.mock.timers.tick(2);
      if (!binding.aborted) await gate.authorize({ url });
    },
    async close() { calls.push('page'); },
  };
  const calls = diagnostic(t, {
    version: () => files.version,
    newContext: async () => ({ newPage: async () => page, close: async () => { calls.push('context'); } }),
    async close() { calls.push('browser'); },
  });
  t.mock.method(BrowserRequestGate.prototype, 'bind', async function (_, signal) {
    gate = this;
    binding = signal;
    t.mock.timers.tick(14999);
  });
  assert.deepEqual(await probeBrowser(files), { verified: true, cleanup_failed: false });
  assert.deepEqual(calls, ['browser', 'page', 'context', 'gate', 'proxy']);
});

test('RF2d doctor still aborts a binding in progress at its deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let expired = false;
  const page = { async close() { calls.push('page'); } };
  const calls = diagnostic(t, {
    version: () => files.version,
    newContext: async () => ({ newPage: async () => page, close: async () => { calls.push('context'); } }),
    async close() { calls.push('browser'); },
  });
  t.mock.method(BrowserRequestGate.prototype, 'bind', async (_, signal) => {
    t.mock.timers.tick(15000);
    expired = signal.aborted;
    signal.throwIfAborted();
  });
  assert.deepEqual(await probeBrowser(files), { verified: false, cleanup_failed: false });
  assert.equal(expired, true);
  assert.deepEqual(calls, ['browser', 'page', 'context', 'gate', 'proxy']);
});

for (const phase of ['launch', 'bind']) {
  for (const delta of [-1, 0, 1]) {
    test('RF2d doctor elapsed ' + phase + ' at deadline ' + delta, async t => {
      let now = 0, gate;
      t.mock.method(performance, 'now', () => now);
      const page = {
        async goto(url) { calls.push('goto'); await gate.authorize({ url }); },
        async close() { calls.push('page'); },
      };
      const calls = diagnostic(t, {
        version() { if (phase === 'launch') now += 30000 + delta; return files.version; },
        newContext: async () => ({ newPage: async () => page, close: async () => { calls.push('context'); } }),
        async close() { calls.push('browser'); },
      });
      t.mock.method(BrowserRequestGate.prototype, 'bind', async function () {
        gate = this;
        if (phase === 'bind') now += 15000 + delta;
      });
      const result = await probeBrowser(files);
      assert.deepEqual(result, { verified: delta < 0, cleanup_failed: false });
      const acquired = phase === 'launch' && delta >= 0 ? [] : ['page', 'context'];
      assert.deepEqual(calls, [...(delta < 0 ? ['goto'] : []), 'browser', ...acquired, 'gate', 'proxy']);
    });
  }
}

// A directory error follows the rename. A later operation still needs to
// identify the file just published, without adopting someone else's update.
for (const failure of ['sync', 'close']) {
  for (const next of ['save', 'clear', 'replace', 'rewrite']) {
    test('RF2d published session after directory ' + failure + ' failure then ' + next,
      { skip: process.platform === 'win32' }, async t => {
        const { args, file } = await savedSession(t);
        const session = new SessionStore();
        await session.open(...args);
        try {
          session.state = { marker: 'published' };
          await intercept('open', open => async (...params) => {
            const handle = await open(...params);
            if (params[0] === dirname(file)) {
              const close = handle.close.bind(handle);
              handle[failure] = async () => {
                if (failure === 'close') await close();
                if (next === 'replace') await rename(file, file + '.prior');
                if (next === 'replace' || next === 'rewrite') await writeFile(file, 'external change');
                throw new Error('private fixture directory');
              };
            }
            return handle;
          }, () => assert.rejects(session.save(), storage));
          if (next === 'replace' || next === 'rewrite') {
            await assert.rejects(session.invalidate(), storage);
            assert.equal(await readFile(file, 'utf8'), 'external change');
          } else {
            assert.equal(JSON.parse(await readFile(file)).state.marker, 'published');
            if (next === 'save') {
              session.state = { marker: 'retry' };
              await session.save();
              assert.equal(JSON.parse(await readFile(file)).state.marker, 'retry');
            }
            await session.invalidate();
            await assert.rejects(readFile(file), { code: 'ENOENT' });
          }
        } finally { await session.close(); }
      });
  }
}

for (const fail of [false, true]) {
  test('RF2d shared invalidation waits for unlink, failure=' + fail, async t => {
    const { args, file, bytes } = await savedSession(t);
    const session = new SessionStore(), entered = Promise.withResolvers(), release = Promise.withResolvers();
    await session.open(...args);
    let unlinks = 0;
    try {
      await intercept('unlink', unlink => async path => {
        if (path === file) {
          unlinks++;
          entered.resolve();
          await release.promise;
          if (fail) throw missing();
        }
        return unlink(path);
      }, async () => {
        const first = session.invalidate();
        await entered.promise;
        let finished = false;
        const second = session.invalidate().finally(() => { finished = true; });
        const both = Promise.allSettled([first, second]);
        await tick();
        const early = finished;
        release.resolve();
        const results = await both;
        assert.equal(early, false);
        for (const result of results) {
          assert.equal(result.status, fail ? 'rejected' : 'fulfilled');
          if (fail) storage(result.reason);
        }
        assert.equal(unlinks, 1);
      });
      if (fail) assert.deepEqual(await readFile(file), bytes);
      else await assert.rejects(readFile(file), { code: 'ENOENT' });
      await session.close();
      await session.open(...args);
      await session.save();
      await session.invalidate();
      await assert.rejects(readFile(file), { code: 'ENOENT' });
    } finally { release.resolve(); await session.close(); }
  });
}

for (const phase of ['success', 'write', 'sync', 'close', 'rename']) {
  test('RF2d temporary revision changed after close during ' + phase, async t => {
    const root = await directory(t), temp = join(root, 'owned.tmp'), target = join(root, 'target');
    await writeFile(target, 'previous');
    let closes = 0;
    const change = () => writeFile(temp, 'updated by another writer');
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[0] === temp) {
        if (phase === 'sync') file.sync = async () => { throw new Error('private fixture sync'); };
        const close = file.close.bind(file);
        file.close = async () => {
          closes++;
          await close();
          if (phase !== 'rename') await change();
          if (phase === 'close') throw new Error('private fixture close');
        };
      }
      return file;
    }, () => intercept('rename', move => async (from, to) => {
      if (from === temp && phase === 'rename') {
        await change();
        throw new Error('private fixture rename');
      }
      return move(from, to);
    }, () => assert.rejects(writeAtomicFile(temp, target, async file => {
      await file.writeFile('ours');
      if (phase === 'write') throw new Error('private fixture write');
    }), storage)));
    assert.equal(closes, 1);
    assert.equal(await readFile(target, 'utf8'), 'previous');
    assert.equal(await readFile(temp, 'utf8'), 'updated by another writer');
  });
}

for (const phase of ['missing', 'rewrite', 'unlink', 'normal']) {
  test('RF2d probe completion checks its own removal on ' + phase, async t => {
    const root = await directory(t);
    let probe;
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (String(args[0]).includes('.write-probe-')) {
        probe = args[0];
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          if (phase === 'missing') await rm(probe);
          if (phase === 'rewrite') await writeFile(probe, 'other bytes');
        };
      }
      return file;
    }, () => intercept('unlink', unlink => async path => {
      if (path === probe && phase === 'unlink') throw missing();
      return unlink(path);
    }, async () => {
      const result = await capabilities({ data_dir: root });
      assert.deepEqual(result.data_directory, { checked: true, writable: phase === 'normal' });
    }));
    assert.ok(probe);
    if (phase === 'rewrite') assert.equal(await readFile(probe, 'utf8'), 'other bytes');
    else if (phase === 'unlink') assert.equal(await readFile(probe, 'utf8'), 'probe');
    else assert.deepEqual(await readdir(root), []);
  });
}

for (const phase of ['before', '4999', '5000', '5001', 'idle', 'slow cleanup']) {
  test('RF2d doctor navigation observation ' + phase, async t => {
    let gate, now = 100;
    t.mock.method(performance, 'now', () => now);
    const observe = () => gate.authorize({ url: 'http://collector-doctor.invalid/guard-probe' }).catch(() => {});
    const page = {
      async goto(_url, { timeout }) {
        calls.push('goto ' + timeout);
        if (phase !== 'before' && phase !== 'idle') await observe();
        if (/^\d+$/.test(phase)) now += Number(phase);
        throw new Error('expected navigation refusal');
      },
      async close() { calls.push('page'); },
    };
    const calls = diagnostic(t, {
      version: () => files.version,
      newContext: async () => ({ newPage: async () => page, close: async () => { calls.push('context'); } }),
      async close() { calls.push('browser'); },
    });
    t.mock.method(BrowserRequestGate.prototype, 'bind', async function () {
      gate = this;
      now += 14999;
      if (phase === 'before') await observe();
    });
    t.mock.method(BrowserRequestGate.prototype, 'idle', async () => {
      calls.push('idle');
      if (phase === 'idle') await observe();
      if (phase === 'slow cleanup') now += 5001;
    });
    const verified = phase === '4999' || phase === 'slow cleanup';
    assert.deepEqual(await probeBrowser(files), { verified, cleanup_failed: false });
    assert.deepEqual(calls, ['goto 5000', 'idle', 'browser', 'page', 'context', 'gate', 'proxy']);
  });
}

// Reading a complete JSON prefix must not hide an incomplete or mixed input.
for (const phase of ['early EOF', 'truncate', 'append', 'rewrite', 'stat', 'stable']) {
  test('RF2d bounded snapshot ' + phase, async t => {
    const path = join(await directory(t), 'input.json');
    const original = '{"n":1}    ';
    await writeFile(path, original);
    let reads = 0, closes = 0;
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      const read = file.read.bind(file), stat = file.stat.bind(file), close = file.close.bind(file);
      file.stat = async (...args) => {
        if (phase === 'stat' && reads) throw new Error('final stat failed');
        return stat(...args);
      };
      file.read = async (buffer, offset, length, position) => {
        if (reads && phase === 'early EOF') return { buffer, bytesRead: 0 };
        const part = await read(buffer, offset, Math.min(7, length), position);
        if (++reads === 1) {
          if (phase === 'truncate') await writeFile(path, original.trim());
          if (phase === 'append') await writeFile(path, original + ' ');
          if (phase === 'rewrite') {
            await writeFile(path, original.replace('1', '2'));
            await utimes(path, 100, 100);
          }
        }
        return part;
      };
      file.close = async () => { closes++; await close(); };
      return file;
    }, async () => {
      const pending = readBoundedFile(path, 32);
      if (phase === 'stable') assert.equal((await pending).toString(), original);
      else await assert.rejects(pending);
    });
    assert.equal(closes, 1);
  });
}

async function afterInputClose(path, action, run) {
  return intercept('open', open => async (...args) => {
    const file = await open(...args);
    if (args[0] === path) {
      const close = file.close.bind(file);
      file.close = async () => { await close(); await action(); };
    }
    return file;
  }, run);
}

for (const expired of [false, true]) for (const apply of [false, true]) {
  test('RF2d prune snapshot expired=' + expired + ' apply=' + apply, async t => {
    const { pruneLocal } = await import('../dist/index.js');
    const { args, file, bytes } = await savedSession(t, expired);
    const replacement = JSON.stringify({ ...JSON.parse(bytes), expires_at: undefined, state: { marker: 'updated' } });
    const target = { source_id: 'fixture', backend: 'impit', session_ref: 'saved' };
    const prune = () => pruneLocal({ data_dir: args[0], target, apply });
    await afterInputClose(file, () => writeFile(file, replacement), () => assert.rejects(prune(), storage));
    assert.equal(await readFile(file, 'utf8'), replacement);
    assert.equal((await prune()).expired_files, 0);
  });
}

async function pendingReceipt(t, state = 'deleting') {
  const data_dir = await directory(t), id = randomUUID(), folder = join(data_dir, 'cleanup', id);
  const path = join(folder, 'receipt.json'), run = state === 'staging' ? join(data_dir, 'runs', id) : join(folder, 'run');
  await mkdir(folder, { recursive: true });
  await mkdir(run, { recursive: true });
  for (const name of ['config.json', 'state.json']) await writeFile(join(run, name), 'data');
  const items = await inventory(run, 'run', () => {}, t.signal);
  await writeReceipt(data_dir, { schema_version: '1', run_id: id, operation_id: randomUUID(), state,
    created_at: new Date().toISOString(), finished_at: null, source_id: 'fixture', snapshot_seq: 1,
    files: 2, bytes: 8, items });
  const options = { data_dir, run_ids: [id] };
  return { id, path, run, options, original: await readFile(path) };
}

for (const change of ['rewrite', 'replace', 'remove']) {
  test('RF2d receipt revision preview after ' + change, async t => {
    const { path, options, id, original } = await pendingReceipt(t);
    const report = await afterInputClose(path, async () => {
      if (change !== 'rewrite') await rename(path, path + '.previous');
      if (change !== 'remove') await writeFile(path, change === 'replace' ? original : original + ' ');
    }, () => planCleanup(options));
    assert.equal(report.entries.find(row => row.run_id === id).reason, 'invalid_cleanup_record');
  });
}

for (const phase of ['staging', 'deleting', 'first unlink', 'last unlink', 'last rmdir']) {
  for (const change of ['rewrite', 'replace', 'remove']) {
    test('RF2d receipt revision ' + phase + ' then ' + change, { skip: process.platform !== 'linux' }, async t => {
      const { path, run, options, original } = await pendingReceipt(t, phase === 'staging' ? 'staging' : 'deleting');
      let changed = false, removed = 0;
      const update = async () => {
        assert.ok(!changed);
        changed = true;
        if (change !== 'rewrite') await rename(path, path + '.previous');
        if (change !== 'remove') await writeFile(path, change === 'replace' ? original : original + ' ');
      };
      const apply = () => executeCleanup(options);
      const result = await intercept('opendir', opendir => async (...args) => {
        const dir = await opendir(...args);
        if (args[0] === run && ['staging', 'deleting'].includes(phase) && !changed) await update();
        return dir;
      }, () => intercept('unlink', unlink => async file => {
        await unlink(file);
        if (dirname(file) === run) {
          removed++;
          if ((removed === 1 && phase === 'first unlink') || (removed === 2 && phase === 'last unlink')) await update();
        }
      }, () => intercept('rmdir', rmdir => async folder => {
        await rmdir(folder);
        if (folder === run && phase === 'last rmdir') await update();
      }, apply)));
      assert.ok(changed);
      assert.equal(result.status, 'partial');
      assert.equal(result.totals.deleted_runs, 0);
      assert.equal(result.totals.pending, 1);
      assert.equal(removed, phase === 'first unlink' ? 1 : phase.startsWith('last') ? 2 : 0);
      if (phase !== 'last rmdir') assert.equal((await readdir(run)).length, 2 - removed);
      if (change === 'remove') await assert.rejects(readFile(path), { code: 'ENOENT' });
      else assert.equal(await readFile(path, 'utf8'), original.toString() + (change === 'rewrite' ? ' ' : ''));
      // Restoring the exact receipt lets recovery finish, including partial deletion.
      await writeFile(path, original);
      assert.equal((await apply()).totals.deleted_runs, 1);
      assert.equal((await apply()).totals.deleted_runs, 0);
    });
  }
}

// SQLite is authoritative on a new recovery attempt. Within that attempt,
// rebuilding a second file must not change which first file we append to.
const pausedRequest = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:9/unused'] };
async function pausedRun(t) {
  const options = { data_dir: await directory(t), pause_signal: AbortSignal.abort() };
  const events = await Array.fromAsync(collect(pausedRequest, { ...options, source: source() }));
  const id = events[0].run_id, folder = join(options.data_dir, 'runs', id);
  assert.equal(events.at(-1).type, 'run_paused');
  return { options, id, folder };
}

async function changedOutput(path, change) {
  const original = await readFile(path);
  if (change !== 'rewrite') await rename(path, path + '.previous');
  if (change === 'replace') await writeFile(path, original);
  if (change === 'rewrite') await writeFile(path, 'independent update');
  return async () => {
    if (change === 'remove') await assert.rejects(readFile(path), { code: 'ENOENT' });
    else assert.deepEqual(await readFile(path), change === 'replace' ? original : Buffer.from('independent update'));
    if (change !== 'rewrite') assert.deepEqual(await readFile(path + '.previous'), original);
  };
}

async function checkRecovery(id, options, folder) {
  const events = await Array.fromAsync(resume(id, options));
  assert.equal(events.at(-1).type, 'run_paused');
  const lines = (await readFile(join(folder, 'events.jsonl'), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(e => e.seq), lines.map((_, i) => i + 1));
  assert.deepEqual(lines.slice(-events.length), events);
  assert.equal(await readFile(join(folder, 'records.jsonl'), 'utf8'), '');
}

for (const change of ['replace', 'rewrite', 'remove']) {
  for (const phase of ['first rename', 'second rename', 'first open', 'second open']) {
    test('RF2d recovery output ' + phase + ' then ' + change, async t => {
      const { options, id, folder } = await pausedRun(t);
      const records = join(folder, 'records.jsonl'), events = join(folder, 'events.jsonl');
      const moving = phase.endsWith('rename');
      const trigger = phase.startsWith('first') ? records : events;
      const target = moving && trigger === records ? events : records;
      let verify;
      await intercept(moving ? 'rename' : 'open', original => async (...args) => {
        const result = await original(...args);
        if (!verify && args[moving ? 1 : 0] === trigger) verify = await changedOutput(target, change);
        return result;
      }, () => assert.rejects(Array.fromAsync(resume(id, options)), storage));
      assert.ok(verify);
      await verify();
      assert.equal((await readRun(id, options)).lifecycle_state, 'paused');
      await checkRecovery(id, options, folder);
    });
  }
}

for (const name of ['records.jsonl', 'events.jsonl']) {
  for (const change of ['missing', 'io error']) {
    test('RF2d recovery output ' + name + ' at open ' + change, async t => {
      const { options, id, folder } = await pausedRun(t);
      const target = join(folder, name);
      let observed = false;
      await intercept('open', open => async (...args) => {
        if (args[0] === target && !observed) {
          observed = true;
          if (change === 'io error') throw missing();
          await rename(target, target + '.previous');
        }
        return open(...args);
      }, () => assert.rejects(Array.fromAsync(resume(id, options)), storage));
      assert.ok(observed);
      if (change === 'missing') await assert.rejects(readFile(target), { code: 'ENOENT' });
      await checkRecovery(id, options, folder);
    });
  }
}

for (const name of ['records.jsonl', 'events.jsonl', 'state.json']) {
  for (const change of ['replace', 'rewrite', 'remove']) {
    test('RF2d active output ' + name + ' then ' + change, async t => {
      const options = { data_dir: await directory(t), pause_signal: AbortSignal.abort() };
      let id, folder, verify;
      const append = RunStore.prototype.appendEvent;
      t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
        const result = await append.call(this, event, ...args);
        if (event.type === 'run_started') {
          id = event.run_id;
          folder = join(options.data_dir, 'runs', id);
          verify = await changedOutput(join(folder, name), change);
        }
        return result;
      });
      await assert.rejects(Array.fromAsync(collect(pausedRequest, { ...options, source: source() })), storage);
      assert.ok(verify);
      await verify();
      assert.equal((await readRun(id, options)).lifecycle_state, 'running');
      await checkRecovery(id, options, folder);
    });
  }
}


for (const phase of ['before write', 'short write', 'sync replace', 'sync rewrite', 'sync remove']) {
  test('RF2d append verification ' + phase, async t => {
    const { options, id, folder } = await pausedRun(t);
    const path = join(folder, 'events.jsonl');
    let applied = false, verify;
    const received = [];
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[0] !== path) return file;
      const write = file.writeFile.bind(file), sync = file.sync.bind(file);
      if (phase === 'before write') {
        const append = RunStore.prototype.append;
        t.mock.method(RunStore.prototype, 'append', async function (handle, ...args) {
          if (!applied && handle === file) {
            applied = true;
            verify = await changedOutput(path, 'replace');
          }
          return append.call(this, handle, ...args);
        });
      } else if (phase === 'short write') {
        file.writeFile = async line => {
          applied = true;
          return write(line.slice(0, -1));
        };
      } else {
        file.sync = async () => {
          await sync();
          if (!applied) {
            applied = true;
            verify = await changedOutput(path, phase.split(' ')[1]);
          }
        };
      }
      return file;
    }, () => assert.rejects(Array.fromAsync(resume(id, options), e => received.push(e)), storage));
    assert.ok(applied);
    assert.deepEqual(received, []);
    if (verify) await verify();
    await checkRecovery(id, options, folder);
  });
}

for (const phase of ['during repair', 'after snapshot']) {
  for (const change of ['replace', 'rewrite', 'remove']) {
    test('RF2d snapshot revision ' + phase + ' then ' + change, async t => {
      const { options, id, folder } = await pausedRun(t);
      const path = join(folder, 'state.json');
      let verify;
      if (phase === 'during repair') {
        const repair = RunStore.prototype.repairOutputs;
        t.mock.method(RunStore.prototype, 'repairOutputs', async function () {
          if (!verify) verify = await changedOutput(path, change);
          return repair.call(this);
        });
      } else {
        const snapshot = RunStore.prototype.snapshot;
        t.mock.method(RunStore.prototype, 'snapshot', async function (name, ...args) {
          await snapshot.call(this, name, ...args);
          if (!verify && name === 'state.json') verify = await changedOutput(path, change);
        });
      }
      const seen = [];
      await assert.rejects(Array.fromAsync(resume(id, options), e => seen.push(e.type)), storage);
      assert.ok(verify);
      await verify();
      assert.deepEqual(seen, phase === 'during repair' ? [] : ['run_resumed']);
      await checkRecovery(id, options, folder);
    });
  }
}

for (const change of ['missing', 'incomplete']) {
  test('RF2d recovery output prior ' + change + ' files are rebuilt', async t => {
    const { options, id, folder } = await pausedRun(t);
    for (const name of ['events.jsonl', 'records.jsonl', 'state.json']) {
      const path = join(folder, name);
      if (change === 'missing') await rm(path);
      else await writeFile(path, '{');
    }
    await checkRecovery(id, options, folder);
    assert.equal(JSON.parse(await readFile(join(folder, 'state.json'), 'utf8')).lifecycle_state, 'paused');
  });
}

// Change the opened file after a successful native write but before the
// caller can sample its size or timestamps. No path replacement is needed.
async function alterWrittenFile(matches, change, run) {
  let hits = 0;
  await intercept('open', open => async (...args) => {
    const file = await open(...args);
    if (!matches(String(args[0]))) return file;
    const write = file.writeFile.bind(file);
    file.writeFile = async data => {
      await write(data);
      // A later line can overwrite a byte appended just past the first
      // line. Include the final write so the change persists to verification.
      hits++;
      const size = (await file.stat()).size;
      const other = await open(args[0], 'r+');
      try {
        if (change === 'truncate') await other.truncate(size - 1);
        else await other.write(Buffer.from([0]), 0, 1, change === 'grow' ? size : size - 1);
      } finally { await other.close(); }
    };
    return file;
  }, run);
  assert.ok(hits > 0);
}

for (const change of ['truncate', 'grow', 'overwrite']) {
  for (const target of ['binary', 'session', 'receipt', 'probe']) {
    test('RF2d publication contents ' + target + ' ' + change, async t => {
      if (target === 'session') {
        const { args, file, bytes } = await savedSession(t);
        const store = new SessionStore();
        await store.open(...args);
        try {
          store.state = { title: '标题 Café' };
          await alterWrittenFile(p => p.endsWith('.tmp'), change, () => assert.rejects(store.save(), storage));
        } finally { await store.close(); }
        assert.deepEqual(await readFile(file), bytes);
      } else if (target === 'receipt') {
        const { path, options, original } = await pendingReceipt(t);
        const receipt = { ...JSON.parse(original), snapshot_seq: 2 };
        await alterWrittenFile(p => p.endsWith('.tmp'), change,
          () => assert.rejects(writeReceipt(options.data_dir, receipt), storage));
        assert.deepEqual(await readFile(path), original);
      } else {
        const root = await directory(t);
        if (target === 'probe') {
          await alterWrittenFile(p => p.includes('.write-probe-'), change, async () => {
            assert.deepEqual((await capabilities({ data_dir: root })).data_directory, { checked: true, writable: false });
          });
        } else {
          const temp = join(root, 'binary.tmp'), file = join(root, 'binary');
          await writeFile(file, 'prior');
          await alterWrittenFile(p => p === temp, change, () => assert.rejects(
            writeAtomicFile(temp, file, f => f.writeFile(Buffer.alloc(65537, 255))), storage));
          assert.equal(await readFile(file, 'utf8'), 'prior');
        }
      }
    });
  }

  for (const target of ['events.jsonl', 'state.json']) {
    test('RF2d log contents ' + target + ' during recovery ' + change, async t => {
      const { options, id, folder } = await pausedRun(t);
      const path = join(folder, target), saved = await readFile(path);
      await alterWrittenFile(p => p.startsWith(path + '.') && p.endsWith('.tmp'), change,
        () => assert.rejects(Array.fromAsync(resume(id, options)), storage));
      assert.deepEqual(await readFile(path), saved);
      await checkRecovery(id, options, folder);
    });
  }
}

for (const name of ['records.jsonl', 'events.jsonl']) {
  for (const change of ['replace', 'rewrite', 'remove']) {
    test('RF2d log handoff ' + name + ' then ' + change, async t => {
      const { options, id, folder } = await pausedRun(t);
      let verify;
      const repair = RunStore.prototype.repairOutputs;
      t.mock.method(RunStore.prototype, 'repairOutputs', async function () {
        if (!verify) verify = await changedOutput(join(folder, name), change);
        return repair.call(this);
      });
      const seen = [];
      await assert.rejects(Array.fromAsync(resume(id, options), e => seen.push(e.type)), storage);
      assert.ok(verify);
      await verify();
      assert.deepEqual(seen, []);
      await checkRecovery(id, options, folder);
    });
  }
}

test('RF2d log contents same length overwrite during append at nonzero offset', async t => {
  const { options, id, folder } = await pausedRun(t);
  const path = join(folder, 'events.jsonl'), seen = [];
  await alterWrittenFile(p => p === path, 'overwrite', () =>
    assert.rejects(Array.fromAsync(resume(id, options), e => seen.push(e.type)), storage));
  assert.deepEqual(seen, []);
  await checkRecovery(id, options, folder);
});

for (const mode of ['empty', 'chunks', 'short reads', 'early EOF', 'read failure']) {
  test('RF2d verified write ' + mode, async t => {
    const root = await directory(t), path = join(root, 'output'), temp = path + '.tmp';
    const chunks = mode === 'empty' ? [] : ['标题🚀', Buffer.alloc(65537, 3), '', 'end'];
    await writeFile(path, 'before');
    let closes = 0;
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[0] !== temp) return file;
      const read = file.read.bind(file), close = file.close.bind(file);
      file.read = async (buffer, offset, length, position) => {
        if (mode === 'early EOF') return { buffer, bytesRead: 0 };
        if (mode === 'read failure') throw missing();
        return read(buffer, offset, mode === 'short reads' ? Math.min(257, length) : length, position);
      };
      file.close = async () => { closes++; await close(); };
      return file;
    }, async () => {
      const result = writeAtomicFile(temp, path, async file => {
        for (const chunk of chunks) await file.writeFile(chunk);
      });
      if (['early EOF', 'read failure'].includes(mode)) {
        await assert.rejects(result, storage);
        assert.equal(await readFile(path, 'utf8'), 'before');
      } else {
        await result;
        assert.deepEqual(await readFile(path), Buffer.concat(chunks.map(x => Buffer.from(x))));
      }
    });
    assert.equal(closes, 1);
    assert.deepEqual(await readdir(root), ['output']);
  });
}

const writable = { checked: true, writable: true };
const unwritable = { checked: true, writable: false };
const unchecked = { checked: false, writable: null };

for (const mode of ['omitted', 'empty', 'relative', 'getter', 'throwing getter', 'redirect', 'add', 'remove']) {
  test('RF2d doctor options directory ' + mode, async t => {
    const base = await directory(t), first = join(base, 'first'), second = join(base, 'second');
    const options = {};
    let reads = 0;
    if (mode === 'getter' || mode === 'throwing getter') {
      Object.defineProperty(options, 'data_dir', { get() {
        if (mode === 'throwing getter') throw missing();
        return ++reads === 1 ? first : second;
      } });
    } else if (mode === 'empty') options.data_dir = '';
    else if (mode === 'relative') options.data_dir = 'relative';
    else if (mode === 'redirect' || mode === 'remove') options.data_dir = first;
    const pending = capabilities(options);
    if (mode === 'redirect' || mode === 'add') options.data_dir = second;
    if (mode === 'remove') delete options.data_dir;
    const report = await pending;
    const valid = ['getter', 'redirect', 'remove'].includes(mode);
    const expected = valid ? writable : ['omitted', 'add'].includes(mode) ? unchecked : unwritable;
    assert.deepEqual(report.data_directory, expected);
    assert.deepEqual(await readdir(base), valid ? ['first'] : []);
    if (valid) assert.deepEqual(await readdir(first), []);
    if (mode === 'getter') assert.equal(reads, 1);
  });
}

for (const mode of ['redirect', 'getter', 'throwing getter', 'replace', 'malformed', 'open failure', 'close failure']) {
  test('RF2d doctor manifest ' + mode, async t => {
    const root = await directory(t), path = join(root, 'manifest'), other = join(root, 'other');
    const location = { build: 'fixture', directory: root };
    const manifest = JSON.stringify({ schema_version: '1', chromium: location, camoufox: location });
    await writeFile(path, mode === 'malformed' ? '{' : manifest);
    await writeFile(other, manifest);
    let reads = 0, closes = 0, locks = 0;
    const paths = [];
    const options = { data_dir: root, browser_manifest: path };
    if (mode.includes('getter')) Object.defineProperty(options, 'browser_manifest', { get() {
      reads++;
      if (mode === 'throwing getter') throw missing();
      return reads === 1 ? path : other;
    } });
    await intercept('open', open => async (...args) => {
      if (String(args[0]).endsWith('/browsers.lock.json')) locks++;
      if (args[0] !== path && args[0] !== other) return open(...args);
      paths.push(args[0]);
      if (mode === 'open failure' && paths.length === 1) throw missing();
      const file = await open(...args), close = file.close.bind(file);
      file.close = async () => {
        await close();
        if (++closes !== 1) return;
        if (mode === 'replace') await rename(other, path);
        if (mode === 'close failure') throw missing();
      };
      return file;
    }, async () => {
      const pending = capabilities(options);
      if (mode === 'redirect') options.browser_manifest = other;
      const report = await pending;
      assert.deepEqual(report.data_directory, writable);
      assert.equal(report.backends.chromium.available, false);
      assert.equal(report.backends.camoufox.available, false);
      assert.doesNotMatch(JSON.stringify(report), /private fixture/);
      if (mode.includes('getter')) assert.equal(reads, 1);
      assert.deepEqual(paths, mode === 'throwing getter' ? [] : [path]);
      assert.equal(closes, ['open failure', 'throwing getter'].includes(mode) ? 0 : 1);
      // HTTP also needs the lock for the run binding, even on a bad manifest.
      assert.equal(locks, 1);
      // A failed read or a previous result must not be cached across calls.
      await writeFile(path, manifest);
      await capabilities({ browser_manifest: path });
      assert.equal(locks, 2);
      assert.equal(paths.length, mode === 'throwing getter' ? 1 : 2);
      assert.equal(paths.at(-1), path);
    });
  });
}

for (const phase of ['success', 'open', 'sync', 'close', 'sync and close']) {
  test('RF2d doctor directory flush ' + phase, { skip: process.platform === 'win32' }, async t => {
    const root = await fs.promises.realpath(await directory(t)), calls = [];
    await intercept('open', open => async (...args) => {
      if (args[0] !== root) return open(...args);
      calls.push('open');
      if (phase === 'open') throw missing();
      const file = await open(...args), close = file.close.bind(file), sync = file.sync.bind(file);
      file.sync = async () => {
        calls.push('sync');
        if (phase.includes('sync')) throw missing();
        await sync();
      };
      file.close = async () => {
        calls.push('close');
        await close();
        if (phase.includes('close')) throw missing();
      };
      return file;
    }, () => intercept('unlink', unlink => async path => {
      await unlink(path);
      if (path.includes('.write-probe-')) calls.push('removed');
    }, async () => {
      const result = await capabilities({ data_dir: root });
      assert.deepEqual(result.data_directory, phase === 'success' ? writable : unwritable);
      assert.doesNotMatch(JSON.stringify(result), /private fixture/);
    }));
    assert.deepEqual(calls, phase === 'open' ? ['removed', 'open'] : ['removed', 'open', 'sync', 'close']);
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual((await capabilities({ data_dir: root })).data_directory, writable);
  });
}

for (const change of ['move', 'replace', 'file', 'unrelated', 'alias', 'retarget']) {
  test('RF2d doctor directory after removal ' + change, { skip: process.platform === 'win32' }, async t => {
    const base = await directory(t), root = join(base, 'data'), prior = join(base, 'prior');
    const alias = join(base, 'alias'), other = join(base, 'other');
    const viaAlias = change === 'alias' || change === 'retarget';
    await mkdir(root);
    await mkdir(other);
    if (viaAlias) await fs.promises.symlink(root, alias);
    let removed = 0;
    await intercept('unlink', unlink => async path => {
      await unlink(path);
      if (!path.includes('.write-probe-')) return;
      removed++;
      if (change === 'retarget') { await unlink(alias); await fs.promises.symlink(other, alias); }
      if (change === 'unrelated') await writeFile(join(root, 'note'), 'other');
      if (['move', 'replace', 'file'].includes(change)) await rename(root, prior);
      if (change === 'replace') await mkdir(root);
      if (change === 'file') await writeFile(root, 'other');
    }, async () => {
      const result = await capabilities({ data_dir: viaAlias ? alias : root });
      assert.deepEqual(result.data_directory, ['alias', 'unrelated'].includes(change) ? writable : unwritable);
    });
    assert.equal(removed, 1);
    assert.deepEqual(await readdir(other), []);
    if (change === 'file') assert.equal(await readFile(root, 'utf8'), 'other');
    if (change === 'unrelated') assert.equal(await readFile(join(root, 'note'), 'utf8'), 'other');
    if (['move', 'replace', 'file'].includes(change)) assert.deepEqual(await readdir(prior), []);
  });
}

for (const change of ['bytes', 'files', 'duplicate', 'missing root', 'missing parent', 'unknown name',
  'early finish', 'missing finish', 'retained items', 'remaining files']) {
  test('RF2d receipt publication rejects ' + change, async t => {
    const { id, path, options, original } = await pendingReceipt(t);
    const receipt = JSON.parse(original);
    const file = receipt.items.find(item => item.kind === 'file');
    if (change === 'bytes') receipt.bytes++;
    if (change === 'files') receipt.files++;
    if (change === 'duplicate') receipt.items.push(receipt.items.find(item => !item.path));
    if (change === 'missing root') Object.assign(receipt, { items: [], files: 0, bytes: 0 });
    if (change === 'missing parent') file.path = 'artifacts/1700000000000-' + randomUUID() + '.raw';
    if (change === 'unknown name') file.path = 'other.txt';
    if (change === 'early finish') receipt.finished_at = receipt.created_at;
    if (['missing finish', 'retained items', 'remaining files'].includes(change)) {
      receipt.state = 'completed';
      if (change !== 'missing finish') receipt.finished_at = receipt.created_at;
      if (change !== 'retained items') receipt.items = [];
      if (change !== 'remaining files') await rename(join(dirname(path), 'run'), join(options.data_dir, 'prior'));
    }
    await assert.rejects(writeReceipt(options.data_dir, receipt));
    assert.deepEqual(await readFile(path), original);
    assert.deepEqual((await readdir(dirname(path))).sort(), change === 'missing finish' || change === 'retained items'
      ? ['receipt.json'] : ['receipt.json', 'run']);
    assert.equal((await readReceipt(options.data_dir, id)).state, 'deleting');
  });
}

test('RF2d receipt publication uses the caller snapshot', async t => {
  const { id, path, options, original } = await pendingReceipt(t);
  const receipt = JSON.parse(original);
  receipt.snapshot_seq++;
  const expected = structuredClone(receipt);
  const pending = writeReceipt(options.data_dir, receipt);
  receipt.run_id = randomUUID();
  receipt.items[0].mtime = '999';
  await pending;
  assert.deepEqual(JSON.parse(await readFile(path)), expected);
  assert.deepEqual(await readReceipt(options.data_dir, id), expected);
});

const cleanupLinux = { skip: process.platform !== 'linux' };
for (const state of ['staging', 'deleting']) for (const location of ['original', 'staged']) {
  test('RF2d receipt residue ' + state + ' unlisted ' + location + ' exports', cleanupLinux, async t => {
    const { id, path, options, original, run } = await pendingReceipt(t, state);
    const extra = location === 'original' ? join(options.data_dir, 'exports', id) : join(dirname(path), 'exports');
    await mkdir(extra, { recursive: true });
    await writeFile(join(extra, 'keep'), 'unrelated');
    const report = await executeCleanup(options);
    assert.equal(report.status, 'partial');
    assert.equal(report.totals.pending, 1);
    assert.equal(report.totals.deleted_runs, 0);
    assert.equal(await readFile(join(extra, 'keep'), 'utf8'), 'unrelated');
    assert.deepEqual(await readFile(path), original);
    assert.deepEqual((await readdir(run)).sort(), ['config.json', 'state.json']);
    await rename(extra, join(options.data_dir, 'saved'));
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 1);
    assert.equal((await readReceipt(options.data_dir, id)).operation_id, JSON.parse(original).operation_id);
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  });
}

for (const phase of ['last rmdir', 'temporary close', 'published']) {
  for (const name of ['run', 'exports', 'original run', 'original exports']) {
    test('RF2d receipt completion ' + phase + ' with ' + name, cleanupLinux, async t => {
      const { id, path, run, options, original } = await pendingReceipt(t);
      const extra = name.startsWith('original')
        ? join(options.data_dir, name === 'original run' ? 'runs' : 'exports', id)
        : join(dirname(path), name);
      let added = 0;
      const add = async () => {
        added++;
        await mkdir(extra, { recursive: true });
        await writeFile(join(extra, 'keep'), 'external');
      };
      const result = await intercept('rmdir', rmdir => async dir => {
        await rmdir(dir);
        if (phase === 'last rmdir' && dir === run) await add();
      }, () => intercept('open', open => async (...args) => {
        const handle = await open(...args);
        if (phase === 'temporary close' && String(args[0]).startsWith(join(dirname(path), 'receipt-'))) {
          const close = handle.close.bind(handle);
          handle.close = async () => { await close(); await add(); };
        }
        return handle;
      }, () => intercept('rename', move => async (from, to) => {
        await move(from, to);
        if (phase === 'published' && to === path) await add();
      }, () => executeCleanup(options))));
      assert.equal(added, 1);
      assert.equal(result.status, 'partial');
      assert.equal(result.totals.pending, 1);
      assert.equal(result.totals.deleted_runs, 0);
      assert.equal(result.totals.deleted_files, 0);
      assert.equal(result.totals.deleted_bytes, 0);
      assert.equal(await readFile(join(extra, 'keep'), 'utf8'), 'external');
      if (phase !== 'published') assert.deepEqual(await readFile(path), original);
      else {
        assert.equal(JSON.parse(await readFile(path)).state, 'completed');
        await assert.rejects(readReceipt(options.data_dir, id), { reason: 'invalid_cleanup_record' });
      }
      await rename(extra, join(options.data_dir, 'saved'));
      assert.equal((await executeCleanup(options)).totals.deleted_runs, phase === 'published' ? 0 : 1);
      const done = await readReceipt(options.data_dir, id);
      assert.equal(done.operation_id, JSON.parse(original).operation_id);
      assert.equal(done.state, 'completed');
      assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
    });
  }
}

for (const place of ['run', 'exports', 'both']) {
  test('RF2d receipt report groups conflicting ' + place + ' paths', async t => {
    const { id, path, options, original } = await pendingReceipt(t, 'staging');
    if (place === 'exports') await rename(join(options.data_dir, 'runs', id), join(options.data_dir, 'saved'));
    if (place !== 'run') await mkdir(join(options.data_dir, 'exports', id), {recursive:true});
    const conflict = { ...JSON.parse(original), state: 'completed', finished_at: new Date().toISOString(), items: [] };
    await writeFile(path, JSON.stringify(conflict));
    const report = await planCleanup(options);
    const entries = report.entries.filter(e => e.paths.some(p => p.endsWith('/' + id)));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].reason, 'invalid_cleanup_record');
    assert.equal(entries[0].decision, 'protected');
    const paths = ['cleanup/' + id];
    if (place !== 'exports') paths.push('runs/' + id);
    if (place !== 'run') paths.push('exports/' + id);
    assert.deepEqual(entries[0].paths, paths);
    assert.equal(await readFile(path, 'utf8'), JSON.stringify(conflict));
  });
}

for (const [name, source_id, valid] of [
  ['empty', '', false], ['leading punctuation', '.bad', false], ['space', 'two words', false],
  ['single character', 'a', true], ['80 characters', 'A' + 'b'.repeat(76) + '-._', true],
]) {
  test('RF2d receipt report source ' + name, async t => {
    const { id, path, options, original } = await pendingReceipt(t);
    const receipt = { ...JSON.parse(original), source_id };
    if (valid) {
      await writeReceipt(options.data_dir, receipt);
      assert.deepEqual(await readReceipt(options.data_dir, id), receipt);
    } else {
      await assert.rejects(writeReceipt(options.data_dir, receipt));
      assert.deepEqual(await readFile(path), original);
      await writeFile(path, JSON.stringify(receipt));
      await assert.rejects(readReceipt(options.data_dir, id), { reason: 'invalid_cleanup_record' });
    }
    const report = await planCleanup(options);
    const rows = report.entries.filter(row => row.run_id === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, valid ? 'cleanup_pending' : 'invalid_cleanup_record');
    assert.equal(rows[0].source_id, valid ? source_id : null);
  });
}

test('RF2d receipt report isolates a malformed source from another pending run', cleanupLinux, async t => {
  const { id, path, run, options: { data_dir }, original } = await pendingReceipt(t);
  const other = await pendingReceipt(t);
  await rename(dirname(other.path), join(data_dir, 'cleanup', other.id));
  const invalid = JSON.stringify({ ...JSON.parse(original), source_id: '中文' });
  await writeFile(path, invalid);
  const preview = await planCleanup({ data_dir });
  assert.equal(preview.scan_complete, true);
  assert.equal(preview.entries.find(row => row.run_id === id).reason, 'invalid_cleanup_record');
  assert.equal(preview.entries.find(row => row.run_id === other.id).reason, 'cleanup_pending');
  const report = await executeCleanup({ data_dir });
  assert.equal(report.totals.deleted_runs, 1);
  assert.equal(report.entries.find(row => row.run_id === id).outcome, 'protected');
  assert.equal(report.entries.find(row => row.run_id === other.id).outcome, 'deleted');
  assert.equal((await readReceipt(data_dir, other.id)).state, 'completed');
  assert.equal(await readFile(path, 'utf8'), invalid);
  assert.deepEqual((await readdir(run)).sort(), ['config.json', 'state.json']);
});

// A conflicting snapshot must stop recovery before even the first log is replaced.
for (const change of ['replace', 'rewrite', 'remove', 'appear']) {
  test('RF2d output preflight state ' + change, async t => {
    const { options, id, folder } = await pausedRun(t);
    const state = join(folder, 'state.json');
    if (change === 'appear') await rm(state);
    const logs = ['records.jsonl', 'events.jsonl'].map(name => join(folder, name));
    for (const path of logs) await writeFile(path, 'incomplete');
    let verify;
    const repair = RunStore.prototype.repairOutputs;
    t.mock.method(RunStore.prototype, 'repairOutputs', async function () {
      if (!verify) {
        if (change === 'appear') {
          await writeFile(state, 'new snapshot');
          verify = async () => assert.equal(await readFile(state, 'utf8'), 'new snapshot');
        } else verify = await changedOutput(state, change);
      }
      return repair.call(this);
    });
    const seen = [], opened = [];
    await intercept('open', open => async (...args) => {
      if (logs.some(path => String(args[0]).startsWith(path + '.'))) opened.push(args[0]);
      return open(...args);
    }, () => assert.rejects(Array.fromAsync(resume(id, options), e => seen.push(e.type)), storage));
    assert.deepEqual(seen, []);
    assert.deepEqual(opened, []);
    await verify();
    for (const path of logs) assert.equal(await readFile(path, 'utf8'), 'incomplete');
    await checkRecovery(id, options, folder);
  });
}

const outputNames = ['records.jsonl', 'events.jsonl', 'state.json'];
for (const publishing of outputNames) for (const other of outputNames) {
  if (publishing === other) continue;
  for (const change of ['replace', 'rewrite', 'remove']) {
    test('RF2d output publication ' + publishing + ' while ' + other + ' changes by ' + change, async t => {
      const { options, id, folder } = await pausedRun(t);
      const destination = join(folder, publishing);
      if (publishing !== 'state.json') await writeFile(destination, 'incomplete');
      const prior = await readFile(destination);
      let verify, temporary;
      const seen = [];
      await intercept('open', open => async (...args) => {
        const handle = await open(...args);
        if (String(args[0]).startsWith(destination + '.') && String(args[0]).endsWith('.tmp')) {
          temporary = args[0];
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            verify = await changedOutput(join(folder, other), change);
          };
        }
        return handle;
      }, () => assert.rejects(Array.fromAsync(resume(id, options), e => seen.push(e.type)), storage));
      assert.ok(verify);
      await verify();
      await assert.rejects(readFile(temporary), { code: 'ENOENT' });
      assert.deepEqual(await readFile(destination), prior);
      assert.deepEqual(seen, publishing === 'state.json' ? ['run_resumed'] : []);
      assert.equal((await readRun(id, options)).lifecycle_state, publishing === 'state.json' ? 'running' : 'paused');
      await checkRecovery(id, options, folder);
    });
  }
}

// At this boundary SQLite already contains the event. Suppress delivery on
// failure, without undoing the commit or deciding on a different ending.
for (const type of ['run_started', 'run_resumed', 'run_paused', 'run_finished']) {
  for (const target of ['records.jsonl', 'state.json']) for (const change of ['replace', 'rewrite', 'remove']) {
    test('RF2d output delivery ' + type + ' after ' + target + ' ' + change, async t => {
      const prior = type === 'run_resumed' ? await pausedRun(t) : undefined;
      const data_dir = prior?.options.data_dir ?? await directory(t);
      const options = { data_dir, pause_signal: AbortSignal.abort() };
      const stream = prior ? resume(prior.id, options) : collect(pausedRequest, {
        data_dir, source: source(), [type === 'run_finished' ? 'signal' : 'pause_signal']: AbortSignal.abort(),
      });
      const seen = [];
      let verify, event, folder;
      await intercept('open', open => async (...args) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith('events.jsonl')) {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            await sync();
            const line = (await readFile(args[0], 'utf8')).trimEnd().split('\n').at(-1);
            if (!line || verify) return;
            const last = JSON.parse(line);
            if (last.type === type) {
              event = last;
              folder = dirname(args[0]);
              verify = await changedOutput(join(folder, target), change);
            }
          };
        }
        return handle;
      }, () => assert.rejects(Array.fromAsync(stream, e => seen.push(e.type)), storage));
      assert.ok(verify);
      await verify();
      assert.deepEqual(seen, type === 'run_started' || type === 'run_resumed' ? [] : ['run_started']);
      const summary = await readRun(event.run_id, { data_dir });
      assert.equal(summary.seq, event.seq);
      assert.equal(summary.lifecycle_state, type === 'run_paused' ? 'paused' : type === 'run_finished' ? 'cancelled' : 'running');
      if (type === 'run_finished') {
        await assert.rejects(Array.fromAsync(resume(event.run_id, options)), { code: 'RESUME_INCOMPATIBLE' });
      } else await checkRecovery(event.run_id, options, folder);
    });
  }
}

for (const missing of [true, false]) {
  test('RF2d output control unrelated update with missing files=' + missing, async t => {
    const { options, id, folder } = await pausedRun(t);
    if (missing) for (const name of outputNames) await rm(join(folder, name));
    const note = join(folder, 'unrelated');
    await intercept('rename', move => async (...args) => {
      await move(...args);
      if (dirname(args[1]) === folder) await writeFile(note, 'keep');
    }, () => checkRecovery(id, options, folder));
    assert.equal(await readFile(note, 'utf8'), 'keep');
    assert.equal(JSON.parse(await readFile(join(folder, 'state.json'))).lifecycle_state, 'paused');
  });
}

// The rename can update ctime. A second change during directory sync must
// not become the revision that authorizes the next write.
const renameLinux = { skip: process.platform !== 'linux' };
async function duringDirectorySync(path, phase, action, operation) {
  let renamed = false, called = false;
  await intercept('rename', move => async (from, to) => {
    await move(from, to);
    if (to === path) renamed = true;
  }, () => intercept('open', open => async (...args) => {
    if (!renamed || args[0] !== dirname(path) || called) return open(...args);
    called = true;
    if (phase === 'open') await action();
    const handle = await open(...args);
    if (phase !== 'open') {
      const real = handle[phase].bind(handle);
      handle[phase] = async () => { await real(); await action(); };
    }
    return handle;
  }, operation));
  assert.ok(called);
}

const fileStamp = 1700000000;
async function changePublished(path, change) {
  const before = await fs.promises.stat(path, { bigint: true });
  // Separate filesystem clock ticks even when all I/O hits the page cache.
  await new Promise(resolve => setTimeout(resolve, 12));
  if (change === 'rewrite') {
    await writeFile(path, 'peer');
    await utimes(path, fileStamp, fileStamp);
  } else if (change === 'mode cycle') {
    await fs.promises.chmod(path, 0o400);
    await fs.promises.chmod(path, 0o600);
  } else if (change === 'link cycle') {
    await fs.promises.link(path, path + '.link');
    await fs.promises.unlink(path + '.link');
  } else if (change === 'read') await readFile(path);
  else await writeFile(path + '.note', 'unrelated');
  const after = await fs.promises.stat(path, { bigint: true });
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'mode', 'nlink']) assert.equal(after[key], before[key]);
  return after.ctimeNs !== before.ctimeNs;
}

for (const phase of ['open', 'sync', 'close']) {
  for (const tracked of [true, false]) for (const change of ['rewrite', 'mode cycle', 'link cycle', 'read', 'unrelated']) {
    test('RF2d rename window ' + phase + ' ' + change + ' tracked=' + tracked, renameLinux, async t => {
      const root = await directory(t), path = join(root, 'output'), temp = path + '.tmp';
      const revision = tracked ? { current: undefined } : undefined;
      const conflict = !['read', 'unrelated'].includes(change);
      let changed;
      await duringDirectorySync(path, phase, async () => {
        changed = await changePublished(path, change);
      }, async () => {
        const write = writeAtomicFile(temp, path, async handle => {
          await handle.writeFile('ours');
          await utimes(temp, fileStamp, fileStamp);
        }, revision);
        if (conflict) await assert.rejects(write, storage);
        else await write;
      });
      assert.equal(changed, conflict);
      assert.equal(await readFile(path, 'utf8'), change === 'rewrite' ? 'peer' : 'ours');
      await assert.rejects(readFile(temp), { code: 'ENOENT' });
      if (conflict && tracked) {
        assert.equal(revision.current, undefined);
        await assert.rejects(writeAtomicFile(temp, path, file => file.writeFile('retry'), revision), storage);
        assert.equal(await readFile(path, 'utf8'), change === 'rewrite' ? 'peer' : 'ours');
      }
    });
  }

  for (const conflict of [true, false]) {
    test('RF2d rename failure ' + phase + ' changed=' + conflict, renameLinux, async t => {
      const root = await directory(t), path = join(root, 'output'), temp = path + '.tmp';
      await writeFile(path, 'prior');
      const prior = await fs.promises.stat(path, { bigint: true }), revision = { current: prior };
      let changed;
      await duringDirectorySync(path, phase, async () => {
        if (conflict) changed = await changePublished(path, 'rewrite');
        throw new Error('private fixture sync');
      }, () => assert.rejects(writeAtomicFile(temp, path, async file => {
        await file.writeFile('ours');
        await utimes(temp, fileStamp, fileStamp);
      }, revision)));
      assert.equal(await readFile(path, 'utf8'), conflict ? 'peer' : 'ours');
      if (conflict) {
        assert.equal(changed, true);
        assert.equal(revision.current, prior);
      }
      const retry = writeAtomicFile(temp, path, file => file.writeFile('retry'), revision);
      if (conflict) await assert.rejects(retry, storage);
      else await retry;
      assert.equal(await readFile(path, 'utf8'), conflict ? 'peer' : 'retry');
      assert.deepEqual(await readdir(root), ['output']);
    });
  }
}

for (const change of ['permissions', 'remove', 'replace', 'stat error']) {
  test('RF2d rename baseline ' + change + ' still syncs the directory', renameLinux, async t => {
    const root = await directory(t), path = join(root, 'target'), temp = path + '.tmp';
    let renamed = false, failed = false, synced = 0;
    await intercept('rename', move => async (from, to) => {
      await move(from, to);
      if (to !== path) return;
      renamed = true;
      if (change === 'permissions') await fs.promises.chmod(path, 0o400);
      if (change === 'remove' || change === 'replace') await move(path, path + '.saved');
      if (change === 'replace') await writeFile(path, 'peer');
    }, () => intercept('lstat', stat => async (...args) => {
      if (renamed && args[0] === path && change === 'stat error' && !failed) {
        failed = true;
        throw Object.assign(new Error('private fixture stat'), { code: 'EIO' });
      }
      return stat(...args);
    }, () => intercept('open', open => async (...args) => {
      const handle = await open(...args);
      if (args[0] === root) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); synced++; };
      }
      return handle;
    }, () => assert.rejects(writeAtomicFile(temp, path, file => file.writeFile('ours'))))));
    assert.equal(synced, 1);
    assert.equal(failed, change === 'stat error');
    await assert.rejects(readFile(temp), { code: 'ENOENT' });
    if (change !== 'remove') assert.equal(await readFile(path, 'utf8'), change === 'replace' ? 'peer' : 'ours');
    if (change === 'remove' || change === 'replace') assert.equal(await readFile(path + '.saved', 'utf8'), 'ours');
  });
}

for (const phase of ['open', 'close']) {
  for (const name of outputNames) {
    test('RF2d rename recovery ' + name + ' directory ' + phase, renameLinux, async t => {
      const { options, id, folder } = await pausedRun(t);
      const path = join(folder, name), seen = [];
      let changed;
      await duringDirectorySync(path, phase, async () => {
        changed = await changePublished(path, 'mode cycle');
      }, () => assert.rejects(Array.fromAsync(resume(id, options), e => seen.push(e.type)), storage));
      assert.equal(changed, true);
      assert.deepEqual(seen, name === 'state.json' ? ['run_resumed'] : []);
      assert.equal((await readRun(id, options)).lifecycle_state, name === 'state.json' ? 'running' : 'paused');
      await checkRecovery(id, options, folder);
    });
  }

  test('RF2d rename receipt directory ' + phase, renameLinux, async t => {
    const { id, path, options, original } = await pendingReceipt(t);
    const receipt = { ...JSON.parse(original), snapshot_seq: 2 };
    let changed;
    await duringDirectorySync(path, phase, async () => {
      changed = await changePublished(path, 'link cycle');
    }, () => assert.rejects(writeReceipt(options.data_dir, receipt), storage));
    assert.equal(changed, true);
    assert.deepEqual(await readReceipt(options.data_dir, id), receipt);
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 1);
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  });
}
