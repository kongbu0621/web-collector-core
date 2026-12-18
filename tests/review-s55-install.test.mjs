import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { browserFiles } from '../dist/backends/browser-files.js';

const run = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const zipAvailable = process.platform !== 'win32' && spawnSync('unzip', ['-v']).status === 0 &&
  spawnSync('python3', ['--version']).status === 0;

// Offline, tiny, never launched. Exercise the standalone script as shipped.
async function setup(t, variant = 'headless') {
  const root = await mkdtemp(join(tmpdir(), 's55-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cache'), pkg = join(root, 'package');
  const script = join(pkg, 'scripts/install-browsers.mjs');
  await mkdir(join(pkg, 'scripts'), { recursive: true });
  await copyFile('scripts/install-browsers.mjs', script);
  await mkdir(cache);
  const manifest = join(cache, 'manifest.json');
  await writeFile(manifest, 'previous');
  const chromium = 'chromium-' + variant;
  const entry = () => ({ version: 'fixture', executable: 'engine', files: { engine: sha('binary'), data: sha('resource') } });
  const builds = { [chromium]: entry(), camoufox: entry() };
  const lock = { schema_version: '1', platform: process.platform + '-' + process.arch, builds };
  const dir = build => join(cache, build + '-' + builds[build].version);
  async function cached(build) {
    await mkdir(dir(build));
    await writeFile(join(dir(build), 'engine'), 'binary', { mode: 0o700 });
    await writeFile(join(dir(build), 'data'), 'resource');
  }
  async function archive(build, fault) {
    const prefix = build === 'camoufox' ? '' : variant === 'full' ? 'chrome-linux64/' : 'chrome-headless-shell-linux64/';
    const file = join(root, build + '.zip');
    await run('python3', ['-c', `
import sys, zipfile
path, prefix, fault = sys.argv[1:]
with zipfile.ZipFile(path, 'w') as z:
    engine = zipfile.ZipInfo(prefix + 'engine')
    engine.external_attr = (0o100644 if fault == 'permissions' else 0o100755) << 16
    z.writestr(engine, 'binary')
    if fault != 'missing':
        z.writestr(prefix + 'data', 'wrong' if fault == 'digest' else 'resource')
`, file, prefix, fault ?? 'valid']);
    builds[build].url = 'https://fixture.invalid/' + build + '.zip';
    builds[build].archive_sha256 = sha(await readFile(file));
  }
  const lockPath = join(pkg, 'browsers.lock.json');
  async function install({ preload, archives = root, bytes = JSON.stringify(lock), extra = [], timeout = 15000 } = {}) {
    if (bytes !== null) await writeFile(lockPath, bytes);
    const { stdout } = await run(process.execPath, [...(preload ? ['--import', pathToFileURL(preload).href] : []),
      script, '--cache-dir', cache, '--archive-dir', archives, '--chromium', variant, ...extra], { timeout });
    assert.deepEqual(JSON.parse(stdout), { manifest, installed: ['chromium', 'camoufox'], runtime_downloads: false });
  }
  async function intact() {
    assert.equal(await readFile(manifest, 'utf8'), 'previous');
    assert.deepEqual((await readdir(cache)).filter(name => name.startsWith('.')), []);
  }
  return { root, lock, lockPath, builds, chromium, manifest, dir, cached, archive, install, intact };
}

for (const [variant, backend, fault] of [
  ['headless', 'chromium', 'digest'], ['full', 'chromium', 'missing'], ['full', 'chromium', 'permissions'],
  ['headless', 'camoufox', 'missing'], ['full', 'camoufox', 'digest'], ['headless', 'camoufox', 'permissions'],
]) {
  test('S5.5 failed extraction leaves a retryable cache / ' + [variant, backend, fault].join(' '),
    { skip: !zipAvailable }, async t => {
      const ctx = await setup(t, variant);
      const build = backend === 'chromium' ? ctx.chromium : 'camoufox';
      const peer = backend === 'chromium' ? 'camoufox' : ctx.chromium;
      await ctx.cached(peer);
      await ctx.archive(build, fault);
      await assert.rejects(ctx.install());
      await ctx.intact();
      await assert.rejects(readdir(ctx.dir(build)), { code: 'ENOENT' });
      assert.equal(await readFile(join(ctx.dir(peer), 'engine'), 'utf8'), 'binary');
      await ctx.archive(build);
      await ctx.install();
      for (const engine of ['chromium', 'camoufox']) {
        const files = await browserFiles(ctx.manifest, engine, JSON.stringify(ctx.lock));
        assert.equal(files.directory, await realpath(ctx.dir(engine === backend ? build : peer)));
        files.recheck();
      }
    });
}

for (const fault of ['unlisted', 'permissions', 'schema', 'version', 'archives']) {
  test('S5.5 reject unusable cache or installer inputs / ' + fault,
    { skip: fault === 'permissions' && process.platform === 'win32' }, async t => {
      const ctx = await setup(t);
      if (fault === 'version') ctx.builds.camoufox.version = 'bad version';
      await ctx.cached(ctx.chromium);
      await ctx.cached('camoufox');
      const engine = join(ctx.dir('camoufox'), 'engine');
      if (fault === 'unlisted') delete ctx.builds.camoufox.files.engine;
      if (fault === 'permissions') await chmod(engine, 0o600);
      if (fault === 'schema') ctx.lock.schema_version = '2';
      await assert.rejects(ctx.install(fault === 'archives' ? { archives: '' } : {}));
      await ctx.intact();
      assert.equal(await readFile(engine, 'utf8'), 'binary');
    });
}

test('S5.5 recheck Chromium after hashing Camoufox before replacing the manifest', async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.cached('camoufox');
  const preload = join(ctx.root, 'change.mjs');
  const earlier = join(ctx.dir(ctx.chromium), 'data');
  await writeFile(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.createReadStream;
    fs.createReadStream = (path, ...args) => {
      if (path === ${JSON.stringify(join(ctx.dir('camoufox'), 'data'))})
        fs.writeFileSync(${JSON.stringify(earlier)}, 'modified');
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  await assert.rejects(ctx.install({ preload }), /changed during verification/);
  assert.equal(await readFile(earlier, 'utf8'), 'modified');
  await ctx.intact();
});

for (const [fault, encode] of [
  ['duplicate member', text => text.replace('"engine":', '"eng\\u0069ne":"other","engine":')],
  ['oversize', text => text.padEnd(1048577)],
  ['invalid UTF-8', text => Buffer.concat([Buffer.from('{"note":"'), Buffer.of(255), Buffer.from('",' + text.slice(1))])],
]) test('S5.5 reject a lock the runtime cannot read / ' + fault, async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.cached('camoufox');
  const bytes = encode(JSON.stringify(ctx.lock));
  await assert.rejects(ctx.install({ bytes }));
  await ctx.intact();
});

test('S5.5 lock at byte ceiling accepts BOM, escaped quotes and colons', async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.cached('camoufox');
  const bytes = Buffer.alloc(1048576, 32);
  bytes.write('\uFEFF' + JSON.stringify({ ...ctx.lock, note: ['测试: "a:b"', 'https://example.invalid/'] }));
  await ctx.install({ bytes });
  const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  for (const backend of ['chromium', 'camoufox']) (await browserFiles(ctx.manifest, backend, text)).recheck();
});

test('S5.5 do not publish against an obsolete lock', async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.cached('camoufox');
  const preload = join(ctx.root, 'update.mjs');
  await writeFile(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.createReadStream;
    fs.createReadStream = (path, ...args) => {
      if (path === ${JSON.stringify(join(ctx.dir('camoufox'), 'data'))})
        fs.writeFileSync(${JSON.stringify(ctx.lockPath)}, '{}');
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  await assert.rejects(ctx.install({ preload }), /lock changed/i);
  assert.equal(await readFile(ctx.lockPath, 'utf8'), '{}');
  await ctx.intact();
});

test('S5.5 repeated directory flags do not silently select the last path', async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.cached('camoufox');
  await assert.rejects(ctx.install({ extra: ['--archive-dir', ctx.root] }));
  await ctx.intact();
});

for (const token of ['1e309', '1e-400', '9007199254740993', '0.10000000000000001']) {
  test('S5.5 reject a lossy lock number before publishing / ' + token, async t => {
    const ctx = await setup(t);
    await ctx.cached(ctx.chromium);
    await ctx.cached('camoufox');
    await ctx.install();
    const bytes = JSON.stringify(ctx.lock).replace('{', '{"metadata":[' + token + '],');
    await assert.rejects(browserFiles(ctx.manifest, 'chromium', bytes));
    await writeFile(ctx.manifest, 'previous');
    await assert.rejects(ctx.install({ bytes }));
    await ctx.intact();
  });
}

test('S5.5 accept exact numeric spellings supported by the runtime', async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.cached('camoufox');
  const bytes = JSON.stringify(ctx.lock).replace('{', '{"metadata":[-0,0.120e1,1e+03,5e-324,9007199254740992],');
  await ctx.install({ bytes });
  (await browserFiles(ctx.manifest, 'chromium', bytes)).recheck();
});

test('S5.5 an offline ZIP must not wait for a FIFO writer', { skip: !zipAvailable }, async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  const archive = join(ctx.root, 'camoufox.zip');
  ctx.builds.camoufox.url = 'https://fixture.invalid/camoufox.zip';
  ctx.builds.camoufox.archive_sha256 = sha('test');
  await run('python3', ['-c', 'import os,sys; os.mkfifo(sys.argv[1])', archive]);
  await assert.rejects(ctx.install({ timeout: 5000 }), error => {
    assert.equal(error.killed, false);
    assert.match(error.stderr, /regular file/);
    return true;
  });
  await ctx.intact();
  await rm(archive);
  await ctx.archive('camoufox');
  await ctx.install();
});

test('S5.5 recheck the offline archive before extraction', { skip: !zipAvailable }, async t => {
  const ctx = await setup(t);
  await ctx.cached(ctx.chromium);
  await ctx.archive('camoufox');
  const preload = join(ctx.root, 'archive-change.mjs');
  // All bytes delivered to the hash are correct. Only the revision changes.
  await writeFile(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.createReadStream;
    fs.createReadStream = (path, ...args) => {
      const stream = read(path, ...args);
      if (path === ${JSON.stringify(join(ctx.root, 'camoufox.zip'))})
        stream.once('end', () => fs.utimesSync(path, 1, 1));
      return stream;
    };
    syncBuiltinESMExports();
  `);
  await assert.rejects(ctx.install({ preload }), /archive changed/);
  await ctx.intact();
  await assert.rejects(readdir(ctx.dir('camoufox')), { code: 'ENOENT' });
  await ctx.install();
});

for (const [variant, backend] of [['headless', 'chromium'], ['full', 'camoufox']]) {
  test('S5.5 concurrent cold install shares a verified build / ' + backend, { skip: !zipAvailable }, async t => {
    const ctx = await setup(t, variant);
    const build = backend === 'chromium' ? ctx.chromium : 'camoufox';
    await ctx.cached(build === 'camoufox' ? ctx.chromium : 'camoufox');
    await ctx.archive(build);
    await writeFile(ctx.lockPath, JSON.stringify(ctx.lock));
    // Synchronize only the two attempts to publish this directory. The
    // actual rename, verification and manifest writes all run normally.
    const preload = join(ctx.root, 'race.mjs');
    await writeFile(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync, root = ${JSON.stringify(ctx.root)};
      const wait = new Int32Array(new SharedArrayBuffer(4));
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(ctx.dir(build))}) {
          fs.writeFileSync(root + '/ready-' + process.pid, '');
          const deadline = Date.now() + 10000;
          while (fs.readdirSync(root).filter(s => s.startsWith('ready-')).length < 2) {
            if (Date.now() > deadline) throw new Error('Second installer did not reach publication');
            Atomics.wait(wait, 0, 0, 10);
          }
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
    `);
    const install = () => ctx.install({ preload, bytes: null, timeout: 20000 });
    const outcomes = await Promise.allSettled([install(), install()]);
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    assert.equal((await readdir(ctx.root)).filter(s => s.startsWith('ready-')).length, 2);
    for (const name of ['chromium', 'camoufox'])
      (await browserFiles(ctx.manifest, name, JSON.stringify(ctx.lock))).recheck();
    assert.deepEqual((await readdir(join(ctx.root, 'cache'))).filter(name => name.startsWith('.')), []);
  });
}

for (const fault of ['digest', 'permissions', 'unrelated error']) {
  test('S5.5 concurrent install refuses ' + fault, { skip: !zipAvailable }, async t => {
    const ctx = await setup(t);
    await ctx.cached(ctx.chromium);
    await ctx.archive('camoufox');
    const preload = join(ctx.root, 'peer.mjs');
    await writeFile(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(ctx.dir('camoufox'))}) {
          fs.cpSync(from, to, { recursive: true });
          const fault = ${JSON.stringify(fault)};
          if (fault === 'digest') fs.writeFileSync(to + '/data', 'wrong');
          if (fault === 'permissions') fs.chmodSync(to + '/engine', 0o600);
          if (fault === 'unrelated error') throw Object.assign(new Error('publish failed'), { code: 'EIO' });
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
    `);
    await assert.rejects(ctx.install({ preload }), fault === 'digest' ? /checksum mismatch/ :
      fault === 'permissions' ? /EACCES/ : /publish failed/);
    await ctx.intact();
    assert.equal(await readFile(join(ctx.dir('camoufox'), 'data'), 'utf8'), fault === 'digest' ? 'wrong' : 'resource');
  });
}
