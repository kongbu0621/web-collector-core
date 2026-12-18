import assert from 'node:assert/strict';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneLocal } from '../dist/index.js';
import { retainEvidence } from '../dist/storage/evidence.js';
import { LocalLock } from '../dist/storage/local-lock.js';

const storage = { code: 'STORAGE_ERROR' };
async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 's53-publish-'));
  const run_id = randomUUID(), dir = join(data_dir, 'runs', run_id), area = join(dir, 'artifacts');
  const writer = join(dir, 'writer.sqlite'), lock = new LocalLock(), prior = new Map();
  t.after(async () => { await lock.close(); await rm(data_dir, { recursive: true, force: true }); });
  await mkdir(area, { recursive: true });
  await lock.acquire(writer);
  const store = { run_id, evidenceDirectory: area, committedEvidenceSizes: () => new Map(prior),
    checkWriter: () => lock.assertHeld(), evidenceDeadline: () => Infinity, stageEvidence: (_, confirm) => confirm() };
  const evidence = { raw: true, max_files: 3, max_bytes: 128, retain_seconds: 1 };
  const save = screenshot => retainEvidence(store, { evidence: { ...evidence, screenshot: !!screenshot } },
    { text: 'local sample', screenshot });
  const prune = async () => {
    await lock.close();
    return pruneLocal({ data_dir, target: { run_id }, apply: true });
  };
  return { area, writer, prior, save, prune };
}

function hook(t, object, name, action) {
  const mock = t.mock.method(object, name, action);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

for (const change of ['larger orphan', 'extra staging file', 'changed raw before png']) {
  test('S5.3 inventory before publication / ' + change, async t => {
    const { area, save } = await setup(t);
    const png = change === 'changed raw before png';
    const old = join(area, '9000000000000-' + randomUUID() + '.raw');
    if (!png) await writeFile(old, 'old');
    const { open } = fs.promises;
    let changed;
    hook(t, fs.promises, 'open', async (path, ...args) => {
      const handle = await open(path, ...args);
      if (!path.endsWith(png ? '.png.tmp' : '.raw.tmp')) return handle;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        changed = png ? join(area, (await readdir(area)).find(name => name.endsWith('.raw')))
          : change === 'larger orphan' ? old : old + '.tmp';
        await writeFile(changed, 'x'.repeat(128));
      };
      return handle;
    });
    await assert.rejects(save(png ? Buffer.from([137, 80, 78, 71]) : undefined), storage);
    assert.equal(await readFile(changed, 'utf8'), 'x'.repeat(128));
    const kept = new Set(png ? [changed] : [old, changed]);
    assert.deepEqual(new Set((await readdir(area)).map(name => join(area, name))), kept);
  });
}

for (const failure of ['open', 'read', 'close', 'missing name', 'unexpected name']) {
  test('S5.3 inventory confirmation releases its directory on ' + failure, async t => {
    const { area, save } = await setup(t);
    const { opendirSync } = fs;
    let reads = 0, closes = 0, injected = false;
    hook(t, fs, 'opendirSync', (path, ...args) => {
      if (path !== area || injected) return opendirSync(path, ...args);
      injected = true;
      if (failure === 'open') throw new Error('open');
      const dir = opendirSync(path, ...args);
      const read = dir.readSync.bind(dir), close = dir.closeSync.bind(dir);
      dir.readSync = () => {
        reads++;
        if (failure === 'read') throw new Error('read');
        if (failure === 'missing name') return null;
        if (failure === 'unexpected name' && reads === 1) return { name: 'unexpected' };
        return read();
      };
      dir.closeSync = () => {
        closes++;
        close();
        if (failure === 'close') throw new Error('close');
      };
      return dir;
    });
    await assert.rejects(save(), storage);
    assert.ok(injected);
    assert.equal(closes, Number(failure !== 'open'));
    if (failure === 'unexpected name') assert.equal(reads, 1);
    assert.deepEqual(await readdir(area), []);
    assert.equal((await save()).files.length, 1);
  });
}

for (const when of ['before', 'after']) {
  test('S5.3 publication keeps a destination occupied ' + when + ' the first lookup', async t => {
    const { area, save } = await setup(t);
    const { lstat } = fs.promises;
    let inserted;
    hook(t, fs.promises, 'lstat', async (path, ...args) => {
      if (inserted || !path.endsWith('.raw')) return lstat(path, ...args);
      inserted = path;
      const occupy = () => writeFile(path, 'independent', { flag: 'wx' });
      if (when === 'before') await occupy();
      try { return await lstat(path, ...args); }
      catch (error) {
        if (when === 'after' && error.code === 'ENOENT') await occupy();
        throw error;
      }
    });
    await assert.rejects(save(), storage);
    assert.equal(await readFile(inserted, 'utf8'), 'independent');
    assert.equal((await readdir(area)).length, 1);
  });
}

test('S5.3 publication does not reuse a pruned journal path', async t => {
  const { area, prior, save } = await setup(t);
  const id = randomUUID();
  t.mock.method(Date, 'now', () => 1700000000000);
  hook(t, crypto, 'randomUUID', () => id);
  const [file] = (await save()).files;
  prior.set(file.path, file.bytes);
  await rm(join(area, (await readdir(area))[0]));
  await assert.rejects(save(), storage);
  assert.deepEqual(await readdir(area), []);
});

for (const when of ['writer before rename', 'writer after rename', 'directory before rename']) {
  test('S5.3 publication checks ' + when, { skip: process.platform === 'win32' }, async t => {
    const { area, writer, save } = await setup(t);
    const { open } = fs.promises;
    let changed = false;
    hook(t, fs.promises, 'open', async (path, ...args) => {
      const handle = await open(path, ...args);
      if (when.endsWith('before rename') ? path.endsWith('.raw.tmp') : path === area) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          if (when.startsWith('directory')) {
            await rename(area, area + '-moved');
            await symlink(area + '-moved', area, 'dir');
          } else {
            await rename(writer, writer + '.old');
            await writeFile(writer, '');
          }
          changed = true;
        };
      }
      return handle;
    });
    await assert.rejects(save(), storage);
    assert.equal(changed, true);
    const names = await readdir(area);
    if (when.endsWith('before rename')) assert.deepEqual(names, []);
    else {
      assert.equal(names.length, 1);
      assert.match(names[0], /\.raw$/);
      assert.equal(await readFile(join(area, names[0]), 'utf8'), 'local sample');
    }
  });
}

for (const expires of [-1, 0, 999999999999, 1000000000000, 9999999999999, 10000000000000]) {
  test('S5.3 publication and prune agree on expiry ' + expires, async t => {
    const { area, save, prune } = await setup(t);
    let now = expires - 1000;
    t.mock.method(Date, 'now', () => now);
    if (expires < 0 || expires > 9999999999999) {
      await assert.rejects(save(), storage);
      assert.deepEqual(await readdir(area), []);
      assert.equal((await prune()).removed, 0);
      return;
    }
    const [file] = (await save()).files;
    assert.equal(file.expires_at, new Date(expires).toISOString());
    assert.equal(file.path.split('/').at(-1).slice(0, 14), String(expires).padStart(13, '0') + '-');
    now = expires;
    assert.equal((await prune()).removed, 1);
    assert.deepEqual(await readdir(area), []);
  });
}
