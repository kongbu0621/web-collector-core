import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, source } from './fixture.mjs';

// Use the installed data files and exercise real HTTP against the local fixture.
// Only the private package copy is ever changed.
const root = await mkdtemp(join(tmpdir(), 's51-runtime-'));
const pkg = join(root, 'package'), lock = join(pkg, 'browsers.lock.json');
const original = await readFile('browsers.lock.json', 'utf8');
const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
let sdk, site, data, request;
before(async () => {
  await cp('dist', join(pkg, 'dist'), { recursive: true });
  await cp('package.json', join(pkg, 'package.json'));
  await symlink(await realpath('node_modules'), join(pkg, 'node_modules'), 'junction');
  sdk = await import(pathToFileURL(join(pkg, 'dist/index.js')));
  site = await fixture();
  request = { schema_version:'4', source_id:'fixture', seed_urls:[site.base + '/ok'] };
});
after(async () => {
  try { await site?.close(); } finally { await rm(root, { recursive: true, force: true }); }
});
beforeEach(async () => {
  await restoreLock();
  data = await mkdtemp(join(root, 'data-'));
});
const start = (options = {}) => sdk.collect(request, { data_dir:data, source:config, ...options });
const drain = iterator => Array.fromAsync(iterator);

for (const [label, replace] of [
  ['missing', async () => rm(lock)],
  ['directory', async () => { await rm(lock); await mkdir(lock); }],
  ['invalid UTF-8', async () => writeFile(lock, Buffer.from([0xff]))],
  ['one byte too large', async () => writeFile(lock, Buffer.alloc(1048577, 32))],
]) {
  for (const manifest of [false, true]) test('S5.1 runtime lock ' + label + ', manifest=' + manifest, async () => {
    const hits = site.hits.length;
    await replace();
    const path = manifest ? join(root, 'absent-manifest') : undefined;
    const report = await sdk.capabilities({ data_dir:data, browser_manifest:path });
    const child = spawnSync(process.execPath, [join(pkg, 'dist/cli/index.js'), 'doctor', '--data-dir', data,
      ...(path ? ['--browser-manifest', path] : [])], { encoding:'utf8', timeout:30000 });
    assert.ifError(child.error);
    assert.deepEqual(JSON.parse(child.stdout), report);
    await assert.rejects(start({ browser_manifest:path }).next(), { code:'CAPABILITY_UNAVAILABLE', stage:'preflight' });
    assert.equal(site.hits.length, hits);
    assert.deepEqual(await readdir(data), []);
    assert.equal(report.backends.impit.available, false);
    assert.match(report.backends.impit.reason, /lock/i);
    assert.ok(report.backends.impit.path);
    assert.equal(report.storage_available, true);
    assert.equal(report.data_directory.writable, true);
    assert.equal(child.status, 2);
    assert.ok(!child.stdout.includes(root));
    await restoreLock();
    assert.equal((await sdk.capabilities()).backends.impit.available, true);
  });
}
async function restoreLock() {
  await rm(lock, { recursive:true, force:true });
  await writeFile(lock, original);
}

for (const fault of ['read', 'close', 'both']) test('S5.1 doctor lock failure at ' + fault, async () => {
  const open = fs.promises.open;
  let opens = 0, closes = 0;
  fs.promises.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    if (String(path) !== pathToFileURL(lock).href) return handle;
    opens++;
    if (fault !== 'close') handle.read = async () => { throw new Error('fixture read'); };
    const close = handle.close.bind(handle);
    handle.close = async () => {
      closes++;
      await close();
      if (fault !== 'read') throw new Error('fixture close');
    };
    return handle;
  };
  syncBuiltinESMExports();
  try {
    const report = await sdk.capabilities({ data_dir:data });
    assert.deepEqual([opens, closes], [1, 1]);
    assert.equal(report.backends.impit.available, false);
    for (const backend of Object.values(report.backends))
      assert.equal(backend.reason.includes('cleanup failed'), fault !== 'read');
    assert.doesNotMatch(JSON.stringify(report), /fixture (read|close)/);
    assert.deepEqual(await readdir(data), []);
  } finally {
    fs.promises.open = open;
    syncBuiltinESMExports();
  }
  assert.equal((await sdk.capabilities()).backends.impit.available, true);
});

test('S5.1 binding accepts a lock at the exact byte limit without browser executables', async () => {
  await writeFile(lock, original + ' '.repeat(1048576 - Buffer.byteLength(original)));
  const report = await sdk.capabilities();
  assert.equal(report.backends.impit.available, true);
  assert.equal(report.backends.chromium.available, false);
  assert.equal((await drain(start())).at(-1).data.status, 'success');
});

async function paused() {
  const events = await drain(start({ pause_signal:AbortSignal.abort() }));
  assert.equal(events.at(-1).type, 'run_paused');
  return events[0].run_id;
}
test('S5.1 recovery checks a new lock and keeps the old run resumable on failure', async () => {
  const id = await paused(), hits = site.hits.length;
  const resume = () => sdk.resume(id, {data_dir:data});
  await rm(lock);
  await assert.rejects(resume().next(), {code:'CAPABILITY_UNAVAILABLE'});
  await writeFile(lock, original + ' ');
  await assert.rejects(resume().next(), {code:'RESUME_INCOMPATIBLE'});
  assert.equal(site.hits.length, hits);
  await writeFile(lock, original);
  assert.equal((await drain(resume())).at(-1).data.status, 'success');
  assert.equal(site.hits.length, hits + 1);
});

// Replace only package metadata reads, leaving the loaded client and all I/O
// unchanged. Each operation should have one internally consistent version map.
async function metadata(read, task) {
  const file = join(dirname(fileURLToPath(import.meta.resolve('impit'))), 'package.json');
  const originalRead = fs.readFileSync;
  let count = 0;
  fs.readFileSync = (path, ...args) => path === file
    ? JSON.stringify({ name:'impit', version:read(++count) }) : originalRead(path, ...args);
  syncBuiltinESMExports();
  try { await task(); } finally { fs.readFileSync = originalRead; syncBuiltinESMExports(); }
  return count;
}

for (const later of ['0.14.11', null]) test('S5.1 frozen versions with later metadata ' + later, async () => {
  const count = await metadata(i => i === 1 ? '0.14.10' : i === 2 ? '0.14.12' : later, async () => {
    const [event] = await drain(start());
    assert.equal(event.type, 'run_started');
    const dir = join(data,'runs',event.run_id);
    const stored = JSON.parse((await readFile(join(dir,'events.jsonl'),'utf8')).split('\n')[0]);
    const frozen = JSON.parse(await readFile(join(dir,'config.json'),'utf8'));
    assert.deepEqual(stored.data.versions, event.data.versions);
    assert.equal(frozen.binding, sdk.hash({adapter:event.data.adapter_version, versions:stored.data.versions, browser_lock:original}));
    assert.equal(stored.data.versions.impit, '0.14.10');
  });
  assert.equal(count, 1);
});

test('S5.1 recovery samples dependency versions afresh once per invocation', async () => {
  const id = await paused(), hits = site.hits.length;
  const resume = () => sdk.resume(id, {data_dir:data});
  await metadata(() => '0.14.11', () => assert.rejects(resume().next(), {code:'RESUME_INCOMPATIBLE'}));
  assert.equal(site.hits.length, hits);
  const count = await metadata(i => i === 1 ? '0.14.10' : '0.14.11', async () => {
    assert.equal((await drain(resume())).at(-1).data.status, 'success');
  });
  assert.equal(count, 1);
  assert.equal(site.hits.length, hits + 1);
});

for (const restarting of [false, true]) test('S5.1 HTTP initialization uses frozen Impit version, resume=' + restarting, async t => {
  const id = restarting ? await paused() : undefined;
  const { SessionStore } = await import(pathToFileURL(join(pkg, 'dist/storage/session-store.js')));
  const open = t.mock.method(SessionStore.prototype, 'open');
  await metadata(i => i === 1 ? '0.14.10' : '0.14.11', async () => {
    const events = await drain(id ? sdk.resume(id, { data_dir:data }) : start());
    assert.equal(events.at(-1).data.status, 'success');
    assert.deepEqual(open.mock.calls.map(call => call.arguments.slice(2)), [['impit', '0.14.10']]);
  });
});

// Change one input after the frozen configuration has reached disk. Stop at
// the browser boundary so a test file is never launched as an executable.
for (const mode of ['browser', 'stealth']) for (const change of ['lock', 'executable']) {
  test('S5.1 ' + mode + ' rechecks the executable against the frozen lock after changing ' + change, async t => {
    const { RunStore } = await import(pathToFileURL(join(pkg,'dist/storage/run-store.js')));
    const { BrowserBackend } = await import(pathToFileURL(join(pkg,'dist/backends/browser.js')));
    const directory = await mkdtemp(join(root, 'build-'));
    const manifest = join(directory, 'manifest.json'), executable = join(directory, 'bin');
    const backend = mode === 'browser' ? 'chromium' : 'camoufox';
    const build = mode === 'browser' ? 'chromium-headless' : 'camoufox';
    const digest = createHash('sha256').update('sample').digest('hex');
    const spec = version => JSON.stringify({
      schema_version:'1', platform:process.platform + '-' + process.arch,
      builds:{ [build]:{ version, executable:'bin', files:{ bin:digest } } },
    });
    await writeFile(executable, 'sample', {mode:0o700});
    await writeFile(manifest, JSON.stringify({schema_version:'1', [backend]:{ build, directory }}));
    await writeFile(lock, spec('1.0.0'));
    const initialize = RunStore.prototype.initialize;
    t.mock.method(RunStore.prototype, 'initialize', async function (...args) {
      await initialize.apply(this, args);
      if (change === 'lock') await writeFile(lock, spec('1.0.1'));
      else await writeFile(executable, 'changed');
    });
    const selected = [];
    t.mock.method(BrowserBackend.prototype, 'fetch', async function () {
      selected.push(this.files.version);
      throw new sdk.CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Fixture stops before launch.');
    });
    const [event] = await drain(start({source:{...config,mode}, browser_manifest:manifest}));
    const frozen = JSON.parse(await readFile(join(data,'runs',event.run_id,'config.json'),'utf8'));
    assert.equal(frozen.binding, sdk.hash({adapter:event.data.adapter_version, versions:event.data.versions, browser_lock:spec('1.0.0')}));
    assert.deepEqual(selected, change === 'lock' ? ['1.0.0'] : []);
  });
}
