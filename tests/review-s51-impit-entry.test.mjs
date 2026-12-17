import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { source } from './fixture.mjs';

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const healthy = 'export { Impit } from ' + JSON.stringify(import.meta.resolve('impit'));
const unavailable = { code: 'CAPABILITY_UNAVAILABLE', stage: 'preflight' };

async function installation(t, body = healthy) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 's51-impit-entry-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'pkg'), dist = join(root, 'dist'), dep = join(dist, 'node_modules/impit');
  await mkdir(root);
  for (const file of ['dist', 'package.json', 'browsers.lock.json'])
    await cp(file, join(root, file), { recursive: true });
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  await mkdir(dep, { recursive: true });
  const entry = join(dep, 'index.js');
  await writeFile(join(dep, 'package.json'), JSON.stringify({
    name: 'impit', version: '0.14.10', type: 'module', exports: './index.js',
  }));
  await writeFile(entry, body);
  const data_dir = join(dir, 'data');
  await mkdir(data_dir);
  const load = () => import(pathToFileURL(join(dist, 'index.js')));
  const doctor = () => {
    const cli = spawnSync(process.execPath, [join(dist, 'cli/index.js'), 'doctor'], { encoding: 'utf8', timeout: 30000 });
    assert.ifError(cli.error);
    assert.doesNotMatch(cli.stdout + cli.stderr, /private-entry-failure/);
    return { status: cli.status, impit: JSON.parse(cli.stdout).backends.impit };
  };
  return { root, dist, entry, load, doctor, options: { data_dir, source: source(), pause_signal: AbortSignal.abort() } };
}

function checkUnavailable(impit) {
  assert.equal(impit.path, null);
  assert.equal(impit.available, false);
  assert.match(impit.reason, /Impit/);
  assert.equal(impit.version, '0.14.10'); // Package metadata is independently readable.
}

const broken = 'export class Impit { constructor() { throw Error("private-entry-failure"); } }';

// The pinned package ships both its public wrapper and a native index.js.
// Exercise Node's actual fallback in a fresh package, without an SDK cache.
for (const phase of ['doctor', 'collect', 'resume']) test('S5.1 Impit without its package main / ' + phase, async t => {
  const { entry, load, doctor, options } = await installation(t);
  const dep = dirname(entry);
  await rm(dep, { recursive: true });
  await cp(dirname(fileURLToPath(import.meta.resolve('impit'))), dep, { recursive: true });
  const { main } = JSON.parse(await readFile(join(dep, 'package.json'), 'utf8'));
  await rm(join(dep, main));
  const sdk = await load();
  if (phase === 'doctor') {
    const report = await sdk.capabilities();
    checkUnavailable(report.backends.impit);
    assert.deepEqual(doctor(), { status: 2, impit: report.backends.impit });
  } else if (phase === 'collect') {
    await assert.rejects(Array.fromAsync(sdk.collect(request, options)), unavailable);
    assert.deepEqual(await readdir(options.data_dir), []);
  } else {
    const healthy = await installation(t);
    const [first] = await Array.fromAsync((await healthy.load()).collect(request, options));
    const events = join(options.data_dir, 'runs', first.run_id, 'events.jsonl');
    const original = await readFile(events);
    await assert.rejects(Array.fromAsync(sdk.resume(first.run_id, options)), unavailable);
    assert.deepEqual(await readFile(events), original);
    assert.equal((await Array.fromAsync((await healthy.load()).resume(first.run_id, options))).at(-1).type, 'run_paused');
  }
});

for (const [label, change] of [
  ['removed', entry => rm(entry)],
  ['directory', async entry => { await rm(entry); await mkdir(entry); }],
  ['rewritten', entry => writeFile(entry, broken)],
  ['replaced', async entry => { await writeFile(entry + '.new', broken); await rename(entry + '.new', entry); }],
]) test('S5.1 cached Impit with entry ' + label, async t => {
  const { load, entry, doctor, options } = await installation(t);
  const sdk = await load();
  assert.equal((await sdk.capabilities()).backends.impit.path, entry);
  await change(entry);
  const report = await sdk.capabilities();
  checkUnavailable(report.backends.impit);
  assert.equal(JSON.stringify(report).includes(entry), false);
  const fresh = doctor();
  assert.equal(fresh.status, 2);
  checkUnavailable(fresh.impit);
  for (const mode of ['http', 'auto'])
    await assert.rejects(Array.fromAsync(sdk.collect(request, { ...options, source: source({ mode }) })), unavailable);
  assert.deepEqual(await readdir(options.data_dir), []);
});

test('S5.1 cached Impit does not repair files or advance a paused run after an update', async t => {
  const { load, entry, dist, options, doctor } = await installation(t);
  const sdk = await load();
  const [first] = await Array.fromAsync(sdk.collect(request, options));
  const events = join(options.data_dir, 'runs', first.run_id, 'events.jsonl');
  const before = await readFile(events);
  const { RunStore } = await import(pathToFileURL(join(dist, 'storage/run-store.js')));
  const repair = t.mock.method(RunStore.prototype, 'repairOutputs');
  await writeFile(entry, broken);
  await assert.rejects(Array.fromAsync(sdk.resume(first.run_id, options)), unavailable);
  assert.equal(repair.mock.callCount(), 0);
  assert.deepEqual(await readFile(events), before);
  await writeFile(entry, healthy);
  assert.equal(doctor().status, 0);
});

const removeEntry = "import { unlinkSync } from 'node:fs'; unlinkSync(new URL(import.meta.url));";
test('S5.1 Impit entry disappears during first evaluation', async t => {
  const { load, options } = await installation(t, removeEntry + healthy);
  const sdk = await load();
  const reports = await Promise.all(Array.from({ length: 4 }, () => sdk.capabilities()));
  for (const report of reports) checkUnavailable(report.backends.impit);
  await assert.rejects(Array.fromAsync(sdk.collect(request, options)), unavailable);
  assert.deepEqual(await readdir(options.data_dir), []);
});

test('S5.1 concurrent Impit checks tolerate changes outside the entry', async t => {
  const { load, entry, doctor } = await installation(t);
  const sdk = await load();
  const { impit } = doctor();
  assert.equal(impit.path, entry);
  assert.equal(impit.available, true);
  const probes = Array.from({ length: 8 }, () => sdk.capabilities());
  await writeFile(entry + '.note', 'unrelated');
  for (const report of await Promise.all(probes)) assert.deepEqual(report.backends.impit, impit);
  assert.deepEqual((await sdk.capabilities()).backends.impit, impit);
});

// Exercise the interval after the shared prerequisites passed but before
// publishing a diagnostic or opening a run. No browser is launched.
for (const phase of ['diagnostic', 'browser', 'stealth']) test('S5.1 Impit change during ' + phase, async t => {
  const { load, root, entry, dist, options } = await installation(t);
  const browser_manifest = join(root, 'manifest.json'), bin = join(root, 'bin');
  await writeFile(bin, 'sample', { mode: 0o700 });
  const build = { version: '1.2.3', executable: 'bin', files: { bin: createHash('sha256').update('sample').digest('hex') } };
  await writeFile(join(root, 'browsers.lock.json'), JSON.stringify({
    schema_version: '1', platform: process.platform + '-' + process.arch, builds: { 'chromium-full': build, camoufox: build },
  }));
  await writeFile(browser_manifest, JSON.stringify({
    schema_version: '1', chromium: { build: 'chromium-full', directory: root }, camoufox: { build: 'camoufox', directory: root },
  }));
  const change = "import { unlinkSync } from 'node:fs'; const change = () => unlinkSync(" + JSON.stringify(entry) + ");";
  if (phase === 'diagnostic') {
    await writeFile(join(dist, 'core/doctor-probe.js'), change + `
      export async function probeBrowser(files) {
        if (files.backend === 'camoufox') change();
        return { verified: true, cleanup_failed: false };
      }`);
    const { backends } = await (await load()).capabilities({ browser_manifest });
    checkUnavailable(backends.impit);
    for (const browser of [backends.chromium, backends.camoufox]) {
      assert.equal(browser.available, false);
      assert.equal(browser.reason, backends.impit.reason);
      assert.equal(browser.path, bin);
      assert.equal(browser.launch_verified, true);
    }
  } else {
    await writeFile(join(dist, 'backends/browser.js'), change + 'change(); export class BrowserBackend { fetch() {} close() {} }');
    const sdk = await load();
    await assert.rejects(Array.fromAsync(sdk.collect(request, { ...options, source: source({ mode: phase }), browser_manifest })), unavailable);
    assert.deepEqual(await readdir(options.data_dir), []);
  }
});
