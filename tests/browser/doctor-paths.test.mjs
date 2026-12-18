import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { capabilities } from '../../dist/index.js';
import { browserFiles } from '../../dist/backends/browser-files.js';

const manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest);

test('A02 CLI returns resolved module and verified executable paths with versions', async () => {
  const output = execFileSync(process.execPath, ['dist/cli/index.js', 'doctor', '--browser-manifest', manifest], { encoding: 'utf8' });
  const { backends, versions } = JSON.parse(output);
  // Resolve independently with the backend's ESM conditions and directory.
  // The test directory can see a different copy or a require-only entry.
  const expected = execFileSync(process.execPath, ['--input-type=module', '--eval',
    "import { fileURLToPath } from 'node:url'; process.stdout.write(fileURLToPath(import.meta.resolve('impit')));",
  ], { cwd: new URL('../../dist/backends/', import.meta.url), encoding: 'utf8' });
  assert.equal(backends.impit.path, expected);
  assert.equal(backends.impit.version, versions.impit);
  assert.equal(backends.impit.version, '0.14.10');
  for (const name of ['chromium', 'camoufox']) {
    const pinned = await browserFiles(manifest, name);
    assert.equal(backends[name].available, true);
    assert.equal(backends[name].path, pinned.executable);
    assert.equal(backends[name].version, pinned.version);
  }
});

test('A02 malformed path never enters doctor output', async () => {
  const report = await capabilities({ browser_manifest: 'untrusted-manifest' });
  for (const key of ['chromium', 'camoufox']) {
    assert.equal(report.backends[key].available, false);
    assert.equal(report.backends[key].path, null);
    assert.equal(report.backends[key].version, null);
  }
  assert.ok(!JSON.stringify(report).includes('untrusted-manifest'));
});
