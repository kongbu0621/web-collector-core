import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capabilities, versions } from '../dist/index.js';

// Start with an empty module cache. A top-level import failure would prevent
// the public SDK and the CLI from reaching the diagnostic at all.
const child = `
  import assert from 'node:assert/strict';
  import { registerHooks } from 'node:module';
  import { source } from './tests/fixture.mjs';
  const [missing, root, manifest] = process.argv.slice(1);
  registerHooks({ resolve(name, context, next) {
    if (name === missing) throw new Error('fixture-load-failure');
    return next(name, context);
  } });
  // Isolate the availability decision from the actual browser launch. The
  // real executable checks are covered separately on the pinned platform.
  if (manifest === 'verified-fixture') registerHooks({ load(url, context, next) {
    if (url.endsWith('/backends/browser-files.js')) return { format: 'module', shortCircuit: true,
      source: "export { readBrowserLock } from " + JSON.stringify(url + '?real-lock') + ";" +
        "export const browserFiles = async (_, backend) => ({backend, version:'fixture', executable:'/fixture/'+backend});" +
        "export const browserFileResolver = path => backend => browserFiles(path, backend);" };
    if (url.endsWith('/core/doctor-probe.js')) return { format: 'module', shortCircuit: true,
      source: "export const probeBrowser = async () => ({ verified:true, cleanup_failed:false });" };
    return next(url, context);
  } });
  const { capabilities, collect } = await import('./dist/index.js');
  const report = await capabilities({ data_dir: root, browser_manifest: manifest });
  console.log(JSON.stringify(report));
  if (!report.backends.impit.available) {
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
    const modes = manifest === 'verified-fixture' ? ['browser', 'stealth'] : ['http'];
    for (const mode of modes) {
      await assert.rejects(collect(request, { source: source({ mode }), data_dir: root, browser_manifest: manifest }).next(),
        { code: 'CAPABILITY_UNAVAILABLE', stage: 'preflight' });
    }
  }
  // Node's parseArgs starts at argv[1] when invoked with -e.
  process.argv = [process.execPath, 'doctor', '--data-dir', root];
  if (manifest) process.argv.push('--browser-manifest', manifest);
  await import('./dist/cli/index.js');
`;

for (const [missing, reason] of [
  ['impit', 'Impit'], ['@crawlee/core', 'scheduler'], ['@crawlee/basic', 'scheduler'],
  ['@crawlee/fs-storage', 'storage'], ['@crawlee/fs-storage-native', 'storage'],
  ['playwright', null], ['camoufox-js', null], ['none', null],
]) {
  const probes = ['impit', '@crawlee/basic', '@crawlee/fs-storage-native', 'none'].includes(missing)
    ? ['omitted', 'invalid', 'verified-fixture'] : ['omitted', 'invalid'];
  for (const requested of probes) {
    test('S5.1 doctor missing ' + missing + ', browser manifest=' + requested, async t => {
      const root = await mkdtemp(join(tmpdir(), 's51-doctor-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const verified = requested === 'verified-fixture';
      const manifest = requested === 'omitted' ? [] : [verified ? requested : join(root, 'absent-manifest')];
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', child, '--', missing, root, ...manifest],
        { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 30000 });
      assert.ifError(result.error);
      assert.equal(result.status, reason || requested === 'invalid' ? 2 : 0, result.stderr);
      assert.doesNotMatch(result.stderr + result.stdout, /fixture-load-failure|absent-manifest/);
      const lines = result.stdout.trim().split('\n');
      assert.equal(lines.length, 2);
      const [sdk, cli] = lines.map(line => JSON.parse(line));
      assert.deepEqual(cli, sdk);
      assert.deepEqual(cli.data_directory, { checked: true, writable: true });
      assert.deepEqual(await readdir(root), []);
      assert.equal(cli.storage_available, reason !== 'storage');
      const impit = cli.backends.impit;
      assert.equal(impit.available, reason === null);
      if (reason) assert.match(impit.reason, new RegExp(reason));
      else assert.equal(impit.reason, null);
      if (missing === 'impit') assert.equal(impit.path, null);
      else assert.equal(impit.path, fileURLToPath(import.meta.resolve('impit')));
      for (const name of ['chromium', 'camoufox']) {
        const browser = cli.backends[name];
        assert.equal(browser.available, verified && reason === null);
        assert.equal(browser.launch_verified, verified);
        assert.equal(browser.request_guard_verified, verified);
        assert.equal(browser.version, verified ? 'fixture' : null);
        assert.equal(browser.path, verified ? '/fixture/' + name : null);
        if (verified) assert.equal(browser.reason, impit.reason);
      }
    });
  }
}

for (const [label, version] of [
  ['absent', undefined], ['null', null], ['number', 14], ['array', ['0.14.10']],
  ['object', { name: 'fixture' }], ['empty', ''], ['blank', ' '], ['path', '/fixture'],
  ['malformed suffix', '0.14.10-beta..1'], ['valid release', '0.14.10'], ['pre-release', '1.2.3-rc.1+build.7'],
  ['leading zero major', '01.2.3'], ['leading zero minor', '1.02.3'], ['leading zero patch', '1.2.03'],
  ['leading zero pre-release', '1.2.3-01'], ['leading zero pre-release segment', '1.2.3-rc.01'],
  ['zero and build digits', '0.0.0-0+001'], ['mixed pre-release', '1.2.3-01a.00-x'],
]) {
  test('S5.1 Impit package version ' + label, async () => {
    const entry = fileURLToPath(import.meta.resolve('impit'));
    const metadata = join(dirname(entry), 'package.json');
    const original = fs.readFileSync;
    const expected = ['valid release', 'pre-release', 'zero and build digits', 'mixed pre-release'].includes(label) ? version : null;
    let reads = 0;
    fs.readFileSync = (path, ...args) => {
      if (path !== metadata) return original(path, ...args);
      reads++;
      return JSON.stringify({ name: 'impit', version });
    };
    syncBuiltinESMExports();
    try {
      const report = await capabilities();
      assert.equal(report.backends.impit.path, entry);
      assert.equal(report.backends.impit.available, true);
      assert.equal(report.backends.impit.version, expected);
      assert.equal(report.versions.impit, expected ?? 'unavailable');
      assert.deepEqual(versions(), report.versions);
      assert.ok(Object.values(report.versions).every(value => typeof value === 'string'));
      assert.ok(reads >= 2);
    } finally {
      fs.readFileSync = original;
      syncBuiltinESMExports();
    }
  });
}
