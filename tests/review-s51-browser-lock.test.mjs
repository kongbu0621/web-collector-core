import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { source } from './fixture.mjs';

// Use a private copy of the installed package. Only the launch probe is
// simulated. The manifest, lock, executables, hashes and SDK preflight are real.
const work = await mkdtemp(join(tmpdir(), 's51-lock-'));
after(() => rm(work, { recursive: true, force: true }));
const root = join(work, 'package');
const lockFile = join(root, 'browsers.lock.json'), manifest = join(root, 'manifest.json');
const data = join(work, 'data'), launcher = join(root, 'test-probe.mjs');
const builds = { chromium: 'chromium-headless', camoufox: 'camoufox' };
const versions = { chromium: '151.0.7922.34', camoufox: '152.0.4-beta.30' };
const lock = { schema_version: '1', platform: process.platform + '-' + process.arch, builds: {} };
const probe = `
  import { registerHooks } from 'node:module';
  export const hooks = registerHooks({ load(url, context, next) {
    if (url !== new URL('./dist/core/doctor-probe.js', import.meta.url).href) return next(url, context);
    return { format: 'module', shortCircuit: true,
      source: 'export const probed = []; export async function probeBrowser(files) { probed.push(files.backend); return {verified:true,cleanup_failed:false}; }' };
  } });
`;
let sdk, browserFiles, probed;
before(async () => {
  await cp('dist', join(root, 'dist'), { recursive: true });
  await cp('package.json', join(root, 'package.json'));
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  await mkdir(data);
  const locations = { schema_version: '1' };
  for (const [backend, build] of Object.entries(builds)) {
    const directory = join(work, backend + ' 数据 #1');
    await mkdir(join(directory, 'browser'), { recursive: true });
    if (backend === 'camoufox') {
      await writeFile(join(directory, 'version.json'), JSON.stringify({ version: '152.0.4', release: 'beta.30' }));
    }
    const files = {};
    for (const name of ['bin', 'browser/omni.ja']) {
      const body = backend + name;
      await writeFile(join(directory, name), body, { mode: 0o700 });
      files[name] = createHash('sha256').update(body).digest('hex');
    }
    locations[backend] = { build, directory };
    lock.builds[build] = { version: versions[backend], executable: 'bin', files };
  }
  await writeFile(manifest, JSON.stringify(locations));
  await writeFile(launcher, probe);
  const { hooks } = await import(pathToFileURL(launcher));
  try {
    sdk = await import(pathToFileURL(join(root, 'dist/index.js')));
    ({ probed } = await import(pathToFileURL(join(root, 'dist/core/doctor-probe.js'))));
    ({ browserFiles } = await import(pathToFileURL(join(root, 'dist/backends/browser-files.js'))));
  } finally { hooks.deregister(); }
});

async function check(current, expected, cli = false) {
  await writeFile(lockFile, JSON.stringify(current));
  probed.length = 0;
  const report = await sdk.capabilities({ browser_manifest: manifest, data_dir: data });
  assert.deepEqual(report.data_directory, { checked: true, writable: true });
  assert.deepEqual(probed, expected);
  assert.equal(report.backends.impit.available, true);
  for (const [backend, build] of Object.entries(builds)) {
    const result = report.backends[backend], ok = expected.includes(backend);
    assert.equal(result.available, ok);
    assert.equal(result.launch_verified, ok);
    assert.equal(result.request_guard_verified, ok);
    assert.equal(result.version, ok ? versions[backend] : null);
    assert.equal(result.path, ok ? join(await realpath(work), backend + ' 数据 #1', 'bin') : null);
    if (ok) {
      assert.equal((await browserFiles(manifest, backend)).build, build);
    } else {
      const error = { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_preflight' };
      await assert.rejects(browserFiles(manifest, backend), error);
      const request = { schema_version:'4', source_id:'fixture', seed_urls:['http://127.0.0.1/'] };
      const options = { source:source({ mode: backend === 'chromium' ? 'browser' : 'stealth' }), browser_manifest:manifest, data_dir:data };
      await assert.rejects(sdk.collect(request, options).next(), error);
    }
  }
  if (cli) {
    const child = spawnSync(process.execPath, ['--import',pathToFileURL(launcher).href,join(root,'dist/cli/index.js'),
      'doctor','--browser-manifest',manifest,'--data-dir',data], { encoding:'utf8', timeout:30000 });
    assert.ifError(child.error);
    assert.equal(child.status, expected.length === 2 ? 0 : 2, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), report);
  }
  assert.deepEqual(await readdir(data), []);
}

test('S5.1 both executable digests and nested resources match', () => check(lock, Object.keys(builds), true));
for (const [label, change] of [
  ['unknown lock schema', value => value.schema_version = '2'],
  ['missing lock schema', value => delete value.schema_version],
  ['wrong platform', value => value.platform = 'other'],
]) test('S5.1 shared browser lock ' + label, () => {
  const current = structuredClone(lock);
  change(current);
  return check(current, [], label === 'unknown lock schema');
});

for (const backend of Object.keys(builds)) {
  for (const [label, change] of [
    ['digest absent', entry => delete entry.files.bin],
    ['empty inventory', entry => entry.files = {}],
    ['wrong digest', entry => entry.files.bin = '0'.repeat(64)],
    ['wrong nested digest', entry => entry.files['browser/omni.ja'] = '0'.repeat(64)],
    ['executable is directory', entry => entry.executable = 'browser'],
    ['missing version', entry => delete entry.version],
    ['blank version', entry => entry.version = ' '],
    ['non-string version', entry => entry.version = 123],
    ['alias for executable', entry => entry.executable = 'browser/../bin'],
    ['noncanonical inventory key', entry => entry.files['./bin'] = entry.files.bin],
  ]) test('S5.1 ' + backend + ' lock ' + label, () => {
    const current = structuredClone(lock);
    change(current.builds[builds[backend]]);
    return check(current, Object.keys(builds).filter(key => key !== backend), label === 'digest absent');
  });
}

test('S5.1 Camoufox release mismatch only disables Camoufox before launch', async () => {
  const path = join(work, 'camoufox 数据 #1', 'version.json');
  await writeFile(path, JSON.stringify({ version: '152.0.4', release: 'beta.29' }));
  try { await check(lock, ['chromium'], true); }
  finally { await writeFile(path, JSON.stringify({ version: '152.0.4', release: 'beta.30' })); }
});
