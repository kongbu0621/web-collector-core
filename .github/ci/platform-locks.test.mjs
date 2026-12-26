import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkNative, expectedRows } from './native-report.mjs';
import { accepts, evaluate, verify } from './report.mjs';
import { validateBuild } from '../../scripts/install-browsers.mjs';

test('Windows browser builds must be packaged, pinned and platform specific', () => {
  const pkg = JSON.parse(readFileSync('package.json'));
  assert.ok(pkg.files.includes('browser-locks/win32-x64.json'));
  const base = JSON.parse(readFileSync('browsers.lock.json'));
  const windows = JSON.parse(readFileSync('browser-locks/win32-x64.json'));
  assert.equal(windows.platform, 'win32-x64');
  assert.deepEqual(Object.keys(windows.builds).sort(), ['camoufox', 'chromium-full', 'chromium-headless']);
  for (const [name, entry] of Object.entries(windows.builds)) {
    validateBuild(windows, name);
    assert.equal(entry.version, base.builds[name].version);
    assert.match(entry.executable, /\.exe$/);
    assert.match(entry.archive_sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(entry.archive_sha256, base.builds[name].archive_sha256);
    assert.match(entry.url, /^https:\/\/.*win(?:64|\.x86_64)\.zip$/);
  }
  assert.ok(windows.builds['chromium-full'].files['chrome.dll']);
  assert.ok(windows.builds.camoufox.files['xul.dll']);
});

test('Windows results require the native job, successful download and complete validation', () => {
  const steps = Object.fromEntries(evaluate({}, {}).checks.map(c => [c.id, { outcome: 'success' }]));
  const checks = Object.fromEntries(Object.keys(verify('unused')).map(id => [id, () => ({})]));
  const state = () => evaluate(steps, checks).releaseChecks.find(c => c.id.startsWith('Windows')).status;
  assert.equal(state(), 'PASS');
  assert.equal(accepts(evaluate(steps, checks), true), false);
  delete steps.windows;
  assert.equal(state(), 'NOT_RUN');
  assert.equal(accepts(evaluate(steps, checks), false), false);
  steps.windows = { outcome: 'failure' };
  assert.equal(state(), 'FAIL');
  steps.windows = { outcome: 'cancelled' };
  assert.equal(state(), 'BLOCKED');
  steps.windows = { outcome: 'success' };
  checks.windows = () => { throw Error('invalid'); };
  assert.equal(state(), 'FAIL');
});

test('Windows rejects wrong hosts, stale packages and contradictory lifecycle evidence', () => {
  const platform = 'win32-x64';
  const lock = JSON.parse(readFileSync('browser-locks/' + platform + '.json'));
  const probes = {};
  for (const [name, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    const { version, archive_sha256 } = lock.builds[build];
    probes[name] = { build, version, archive: archive_sha256, launch: true, guard: true };
  }
  const inputs = { head: 'a'.repeat(40), run: '17', platform, node: process.version, build: 'b',
    tests: 'c', lock: 'd', packageSha256: 'e', dependencies: 'f', native: {} };
  const report = { inputs, attempt: '1', probes, rows: expectedRows(probes),
    cleanup: { remainingProcesses: 0, removed: true },
    host: { os: 'Windows_NT', release: '10.0.26100', machine: 'x86_64', cpu: 'AMD64',
      runner: 'Windows-X64', python: 'Python 3.11.15', npm: '11.0.0', sqlite: '3.52.0' } };
  const check = r => checkNative(r, inputs, '1', lock);
  assert.equal(check(report).cases, 18);
  for (const name of Object.keys(inputs)) {
    const copy = structuredClone(report);
    copy.inputs[name] += '1';
    assert.throws(() => check(copy));
  }
  for (const change of [
    r => r.attempt = '2', r => r.host.cpu = 'ARM64', r => r.host.machine = 'aarch64',
    r => r.host.os = 'Linux', r => r.host.runner = 'Linux-X64', r => r.host.release = '',
    r => r.probes.camoufox.guard = false, r => r.probes.chromium.launch = false,
    r => r.rows.pop(), r => r.rows.push(r.rows[0]), r => r.rows[0] = r.rows[1],
    r => r.rows[2].types.splice(5, 1), r => r.rows[3].requests.reverse(),
    r => r.rows[4].status = 'success', r => r.rows[5].pages[0][2] = 'CANCELLED',
    r => r.rows[8].attempts[0][0] = 'impit', r => r.rows[13].attempts[0][1] = 'unknown',
    r => r.cleanup.remainingProcesses++, r => r.cleanup.removed = false,
  ]) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => check(copy));
  }
});


test('Windows inventories reject ambiguous paths, duplicate aliases and missing native libraries', () => {
  const lock = JSON.parse(readFileSync('browser-locks/win32-x64.json'));
  for (const [build, dll, count] of [['camoufox', 'xul.dll', 46], ['chromium-full', 'chrome.dll', 22],
    ['chromium-headless', 'libEGL.dll', 10]]) {
    assert.equal(Object.keys(lock.builds[build].files).length, count);
    for (const bad of ['c:alias', 'dir/name:stream', 'COM1.txt', 'AUX', 'dot.', 'space ', dll.toUpperCase()]) {
      const copy = structuredClone(lock);
      copy.builds[build].files[bad] = '0'.repeat(64);
      assert.throws(() => validateBuild(copy, build), bad);
    }
    const copy = structuredClone(lock);
    delete copy.builds[build].files[dll];
    assert.throws(() => validateBuild(copy, build));
  }
});
