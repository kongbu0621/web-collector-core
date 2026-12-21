import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { source } from './fixture.mjs';

// Install a probe double in a private build. Only the test controls when a
// browser update happens. All installation files and digest checks are real.
const work = await realpath(await mkdtemp(join(tmpdir(), 's51-revisions-')));
const root = join(work, 'package'), data = join(work, 'data');
const manifest = join(root, 'manifest.json');
const engines = ['chromium', 'camoufox'];
const file = (engine, name = 'bin') => join(root, engine, name);
const load = name => import(pathToFileURL(join(root, 'dist', name + '.js')));
let sdk, probe, browserFiles, launchBrowser;
before(async () => {
  await mkdir(data);
  await cp('dist', join(root, 'dist'), { recursive: true });
  await cp('package.json', join(root, 'package.json'));
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  await writeFile(join(root, 'dist/core/doctor-probe.js'), `
    export const probe = {};
    export async function probeBrowser(files) {
      await probe.run(files.backend);
      return { verified: true, cleanup_failed: false };
    }`);
  const locations = { schema_version: '1' }, builds = {};
  for (const engine of engines) {
    await mkdir(file(engine, 'res'), { recursive: true });
    const build = engine === 'chromium' ? 'chromium-full' : engine;
    locations[engine] = { build, directory: join(root, engine) };
    const files = Object.fromEntries(['bin', 'res/data'].map(name =>
      [name, createHash('sha256').update(engine + name).digest('hex')]));
    builds[build] = { version: '1.2.3', executable: 'bin', files };
  }
  await writeFile(manifest, JSON.stringify(locations));
  await writeFile(join(root, 'browsers.lock.json'), JSON.stringify({
    schema_version: '1', platform: process.platform + '-' + process.arch, builds,
  }));
  sdk = await load('index');
  ({ probe } = await load('core/doctor-probe'));
  ({ browserFiles } = await load('backends/browser-files'));
  ({ launchBrowser } = await load('backends/browser-launch'));
});
after(() => rm(work, { recursive: true, force: true }));
beforeEach(async () => {
  for (const engine of engines) {
    await writeFile(file(engine), engine + 'bin', { mode: 0o700 });
    await writeFile(file(engine, 'res/data'), engine + 'res/data');
  }
});

for (const [phase, changed, update] of [
  ['unchanged', [], async () => {}],
  ['removed executable', ['chromium'], () => rm(file('chromium'))],
  ['updated resource', ['camoufox'], () => writeFile(file('camoufox', 'res/data'), 'updated')],
  ['first build replaced during second probe', ['chromium'], async () => {
    const bin = file('chromium');
    await writeFile(bin + '.new', 'Xhromiumbin', { mode: 0o700 });
    await rename(bin + '.new', bin);
  }],
  ['both changed', engines, () => Promise.all(engines.map(engine => rm(file(engine, 'res/data'))))],
  ['unlisted file', [], () => writeFile(file('chromium', 'note'), 'unrelated')],
]) test('S5.1 diagnostic file revision / ' + phase, async () => {
  const calls = [];
  probe.run = async engine => {
    calls.push(engine);
    if (engine === (phase === 'removed executable' ? 'chromium' : 'camoufox')) await update();
  };
  const report = await sdk.capabilities({ browser_manifest: manifest, data_dir: data });
  assert.deepEqual(calls, engines);
  assert.equal(report.backends.impit.available, true);
  assert.equal(report.data_directory.writable, true);
  for (const engine of engines) {
    const ok = !changed.includes(engine), result = report.backends[engine];
    assert.equal(result.available, ok);
    assert.equal(result.launch_verified, ok);
    assert.equal(result.request_guard_verified, ok);
    assert.equal(result.path, ok ? file(engine) : null);
    assert.equal(result.version, ok ? '1.2.3' : null);
    assert.equal(result.reason === null, ok);
    if (!ok) assert.ok(!JSON.stringify(report).includes(file(engine)));
  }
});

for (const engine of engines) test('S5.1 ' + engine + ' inventory changes while hashing the next file', async () => {
  const original = fs.createReadStream;
  let changed = false;
  fs.createReadStream = function (path, ...args) {
    if (path === file(engine, 'res/data')) {
      fs.writeFileSync(file(engine), 'changed');
      changed = true;
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
    const run = sdk.collect(request, { data_dir: data, browser_manifest: manifest, pause_signal: AbortSignal.abort(),
      source: source({ mode: engine === 'chromium' ? 'browser' : 'stealth' }) });
    await assert.rejects(Array.fromAsync(run), { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_preflight' });
    assert.equal(changed, true);
    assert.deepEqual(await readdir(data), []);
  } finally { fs.createReadStream = original; syncBuiltinESMExports(); }
});

test('S5.1 browser metadata stays comparable and cloneable across resolutions', async () => {
  const files = await browserFiles(manifest, 'chromium');
  assert.deepEqual(await browserFiles(manifest, 'chromium'), files);
  assert.deepEqual(structuredClone(files), files);
});

for (const phase of ['before', 'during', 'cancelled', 'unchanged']) {
  test('S5.1 Chromium revision at launch / ' + phase, async t => {
    const files = await browserFiles(manifest, 'chromium');
    const update = () => writeFile(file('chromium', 'res/data'), 'changed');
    const close = t.mock.fn(async () => {});
    const launch = t.mock.method(chromium, 'launch', async () => {
      if (phase === 'during') await update();
      return { version: () => files.version, close };
    });
    if (phase === 'before' || phase === 'cancelled') await update();
    const cancelled = phase === 'cancelled';
    const task = launchBrowser(files, true, cancelled ? AbortSignal.abort() : new AbortController().signal);
    if (phase === 'unchanged') await (await task).browser.close();
    else await assert.rejects(task, cancelled ? { code: 'CANCELLED' }
      : { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
    const expected = Number(phase === 'during' || phase === 'unchanged');
    assert.equal(launch.mock.callCount(), expected);
    assert.equal(close.mock.callCount(), expected);
  });
}
