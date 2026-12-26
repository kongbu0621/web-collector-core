import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { verifyCheckout } from './checkout.mjs';
import { buildDigest, runFiles, testsDigest } from './core.mjs';
import { checkFiles, sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };

const selected = { chromium: 'chromium-headless', camoufox: 'camoufox' };

function inputs(head, run) {
  const files = readdirSync('tests/browser', { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.test.mjs'))
    .map(e => 'tests/browser/' + e.name).sort();
  for (const file of policy.browserFiles) assert.ok(files.includes(file), 'Missing ' + file);
  return { head, run, node: process.version, platform: 'linux-x64', files,
    build: buildDigest(), testsSha256: testsDigest(), lock: sha(readFileSync('browsers.lock.json')) };
}

// Store only build identities and actual probe outcomes, never local paths.
export function probeEvidence(doctor, manifest, lock) {
  assert.equal(lock.platform, 'linux-x64');
  assert.equal(doctor.platform, 'linux');
  assert.equal(doctor.architecture, 'x64');
  assert.equal(doctor.backends.impit.available, true);
  return Object.fromEntries(Object.entries(selected).map(([name, build]) => {
    const backend = doctor.backends[name];
    const pin = lock.builds[build];
    assert.equal(manifest[name].build, build);
    assert.equal(backend.available, true, backend.reason || name);
    assert.equal(backend.launch_verified, true);
    assert.equal(backend.request_guard_verified, true);
    assert.equal(backend.version, pin.version);
    assert.equal(backend.path, join(manifest[name].directory, pin.executable));
    return [name, { build, version: backend.version, archive: pin.archive_sha256,
      launch: backend.launch_verified, guard: backend.request_guard_verified }];
  }));
}

export function checkBrowsers(report, expected, attempt, cases, tap) {
  assert.deepEqual(report.inputs, expected, 'Browser job tested different inputs');
  assert.match(report.attempt, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(report.attempt) <= BigInt(attempt), 'Future browser attempt');
  const lock = JSON.parse(readFileSync('browsers.lock.json'));
  assert.equal(lock.platform, expected.platform);
  for (const [name, build] of Object.entries(selected)) {
    const pin = lock.builds[build];
    assert.deepEqual(report.probes[name], { build, version: pin.version, archive: pin.archive_sha256,
      launch: true, guard: true }, 'Missing or inconsistent ' + name + ' probe');
  }
  assert.deepEqual(report.hashes, { cases: sha(cases), tap: sha(tap) });
  const counts = checkFiles(expected.files, cases, tap);
  assert.ok(counts.tests >= policy.browserTests, 'Below browser regression baseline');
  return { ...counts, files: expected.files.length, probes: report.probes, attempt: report.attempt,
    build: expected.build, testsSha256: expected.testsSha256, lock: expected.lock, hashes: report.hashes };
}

export function verifyBrowsers(report, dir, head, run, attempt) {
  return checkBrowsers(report, inputs(head, run), attempt,
    readFileSync(join(dir, 'cases.ndjson'), 'utf8'), readFileSync(join(dir, 'results.tap'), 'utf8'));
}

if (import.meta.main) {
  const { GITHUB_SHA: head, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt,
    COLLECTOR_TEST_BROWSER_MANIFEST: path } = process.env;
  assert.equal(process.platform + '-' + process.arch, 'linux-x64');
  assert.ok(path && isAbsolute(path), 'Explicit browser installation required');
  verifyCheckout(head);
  const before = inputs(head, run);
  const manifest = readFileSync(path);
  const { capabilities } = await import('../../dist/index.js');
  const probes = probeEvidence(await capabilities({ browser_manifest: path }), JSON.parse(manifest),
    JSON.parse(readFileSync('browsers.lock.json')));
  const dir = 'artifacts/ci';
  const hashes = runFiles(before.files, dir);
  const consumer = JSON.parse(execFileSync(process.execPath, ['scripts/verify-package.mjs'], {
    timeout: 600000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  }));
  verifyCheckout(head);
  assert.deepEqual(readFileSync(path), manifest, 'Browser manifest changed');
  const report = { inputs: before, attempt, probes, hashes, consumer };
  verifyBrowsers(report, dir, head, run, attempt);
  for (const name of policy.browserConsumer) assert.ok(consumer.checks.includes(name), 'Missing ' + name);
  console.log(JSON.stringify(report, null, 2));
}
