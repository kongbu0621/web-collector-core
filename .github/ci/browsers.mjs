import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { probeEvidence } from '../../scripts/browser-acceptance.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { verifyCheckout } from './checkout.mjs';
import { buildDigest, runFiles, testsDigest } from './core.mjs';
import { checkFiles, decodeText, sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };

const selected = { chromium: 'chromium-headless', camoufox: 'camoufox' };

function inventory(platform) {
  assert.ok(['linux-x64', 'linux-arm64'].includes(platform));
  return readFileSync(platform === 'linux-arm64' ? 'browser-locks/linux-arm64.json' : 'browsers.lock.json');
}

function inputs(head, run, platform) {
  const files = readdirSync('tests/browser', { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.test.mjs'))
    .map(e => 'tests/browser/' + e.name).sort();
  for (const file of Object.keys(policy.browserFiles)) assert.ok(files.includes(file), 'Missing ' + file);
  return { head, run, node: process.version, platform, files,
    build: buildDigest(), testsSha256: testsDigest(), lock: sha(inventory(platform)) };
}

export function checkBrowsers(report, expected, attempt, cases, tap) {
  assert.deepEqual(report.inputs, expected, 'Browser job tested different inputs');
  assert.match(report.attempt, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(report.attempt) <= BigInt(attempt), 'Future browser attempt');
  const lock = JSON.parse(inventory(expected.platform));
  assert.equal(lock.platform, expected.platform);
  assert.deepEqual(Object.keys(report.probes).sort(), Object.keys(selected).sort(), 'Unexpected browser probes');
  for (const [name, build] of Object.entries(selected)) {
    const pin = lock.builds[build];
    assert.deepEqual(report.probes[name], { build, version: pin.version, archive: pin.archive_sha256,
      launch: true, guard: true }, 'Missing or inconsistent ' + name + ' probe');
  }
  assert.deepEqual(report.hashes, { cases: sha(cases), tap: sha(tap) });
  const counts = checkFiles(expected.files, cases, tap, policy.browserFiles);
  assert.ok(counts.tests >= policy.browserTests, 'Below browser regression baseline');
  return { ...counts, files: expected.files.length, probes: report.probes, attempt: report.attempt,
    build: expected.build, testsSha256: expected.testsSha256, lock: expected.lock, hashes: report.hashes };
}

// Check the opened file too. A replaced path must not redirect a replay
// outside its evidence or leave it waiting for a pipe writer.
export function readBrowserEvidence(dir, file) {
  const path = join(dir, file);
  const before = lstatSync(path, { bigint: true });
  assert.ok(before.isFile(), 'Expected a regular evidence file: ' + file);
  const unchanged = stat => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    assert.ok(unchanged(fstatSync(fd, { bigint: true })), 'Browser evidence changed while opening: ' + file);
    const bytes = readFileSync(fd);
    // A matching digest for the bytes read does not establish that the
    // named file still holds them. Recheck the path while the inode is held.
    assert.ok(BigInt(bytes.length) === before.size && unchanged(lstatSync(path, { bigint: true })),
      'Browser evidence changed while reading: ' + file);
    return bytes;
  } finally { closeSync(fd); }
}

export function verifyBrowsers(report, dir, head, run, attempt, platform = 'linux-x64') {
  return checkBrowsers(report, inputs(head, run, platform), attempt,
    decodeText(readBrowserEvidence(dir, 'cases.ndjson')), decodeText(readBrowserEvidence(dir, 'results.tap')));
}

export async function runBrowserChecks(dir, head, run, attempt, platform) {
  const path = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
  assert.equal(process.platform + '-' + process.arch, platform);
  assert.ok(path && isAbsolute(path), 'Explicit browser installation required');
  verifyCheckout(head);
  const before = inputs(head, run, platform);
  const manifest = readFileSync(path);
  const { capabilities } = await import('../../dist/index.js');
  const probes = probeEvidence(await capabilities({ browser_manifest: path }), decodeJson(manifest, 'manifest'),
    decodeJson(inventory(platform), 'browser lock'), 'chromium-headless', platform);
  const hashes = runFiles(before.files, dir, policy.browserFiles);
  const consumer = decodeJson(execFileSync(process.execPath, ['scripts/verify-package.mjs'], {
    timeout: 600000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  }), 'browser package report', false);
  assert.equal(consumer.status, 'PASS');
  assert.deepEqual(consumer.browserProbes, probes, 'Installed CLI and SDK probes differ');
  assert.ok(Array.isArray(consumer.checks));
  assert.equal(new Set(consumer.checks).size, consumer.checks.length, 'Duplicate package check');
  for (const name of [...policy.consumer, ...policy.browserConsumer]) assert.ok(consumer.checks.includes(name), 'Missing ' + name);
  verifyCheckout(head);
  assert.deepEqual(readFileSync(path), manifest, 'Browser manifest changed');
  const report = { inputs: before, attempt, probes, hashes, consumer };
  verifyBrowsers(report, dir, head, run, attempt, platform);
  return report;
}

if (import.meta.main) {
  const { GITHUB_SHA: head, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  const report = await runBrowserChecks('artifacts/ci', head, run, attempt, 'linux-x64');
  console.log(JSON.stringify(report, null, 2));
}
