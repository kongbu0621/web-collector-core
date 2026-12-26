import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { probeEvidence } from '../../scripts/browser-acceptance.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { verifyCheckout } from './checkout.mjs';
import { buildDigest, runFiles, testsDigest } from './core.mjs';
import { checkFiles, sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };

const selected = { chromium: 'chromium-headless', camoufox: 'camoufox' };

function inputs(head, run) {
  const files = readdirSync('tests/browser', { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.test.mjs'))
    .map(e => 'tests/browser/' + e.name).sort();
  for (const file of Object.keys(policy.browserFiles)) assert.ok(files.includes(file), 'Missing ' + file);
  return { head, run, node: process.version, platform: 'linux-x64', files,
    build: buildDigest(), testsSha256: testsDigest(), lock: sha(readFileSync('browsers.lock.json')) };
}

export function checkBrowsers(report, expected, attempt, cases, tap) {
  assert.deepEqual(report.inputs, expected, 'Browser job tested different inputs');
  assert.match(report.attempt, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(report.attempt) <= BigInt(attempt), 'Future browser attempt');
  const lock = JSON.parse(readFileSync('browsers.lock.json'));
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

function readText(dir, file) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(join(dir, file)));
}

export function verifyBrowsers(report, dir, head, run, attempt) {
  return checkBrowsers(report, inputs(head, run), attempt,
    readText(dir, 'cases.ndjson'), readText(dir, 'results.tap'));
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
  const probes = probeEvidence(await capabilities({ browser_manifest: path }), decodeJson(manifest, 'manifest'),
    decodeJson(readFileSync('browsers.lock.json'), 'browser lock'));
  const dir = 'artifacts/ci';
  const hashes = runFiles(before.files, dir);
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
  verifyBrowsers(report, dir, head, run, attempt);
  console.log(JSON.stringify(report, null, 2));
}
