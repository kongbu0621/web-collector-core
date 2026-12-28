import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { buildDigest, testsDigest, sha } from './core.mjs';

export function installedDigest(root) {
  const files = readdirSync(join(root, 'dist'), { recursive: true, withFileTypes: true })
    .filter(e => !e.isDirectory()).map(e => {
      assert.ok(e.isFile());
      return relative(root, join(e.parentPath, e.name)).split(sep).join('/');
    }).sort();
  assert.ok(files.includes('dist/index.js'));
  return sha(JSON.stringify(files.map(file => [file, sha(readFileSync(join(root, file)))])));
}

export function expectedRows(probes) {
  const result = [];
  for (const [mode, backend] of Object.entries({ http: 'impit', browser: 'chromium', stealth: 'camoufox' })) {
    const http = mode === 'http';
    const version = http ? null : probes[backend].version;
    const good = ['attempt_started', 'attempt_result', 'record_committed', 'page_result'];
    function success(operation, requests, middle) {
      const types = middle ? [...good, middle, 'run_resumed', ...good] : good;
      result.push({ mode, operation, requests, types: ['run_started', ...types, 'run_finished'],
        attempts: requests.map(() => [backend, version, 'valid', null]),
        pages: requests.map(() => [backend, 'success', null]), records: requests.length, status: 'success' });
    }
    const path = http ? '/ok' : '/dynamic';
    const pair = [path + '?a', path + '?b'];
    if (http) {
      success('cli', ['/ok']);
      success('python', ['/ok']);
      success('crash', pair, 'attempt_started');
    }
    success('resume', pair, 'run_paused');
    result.push({ mode, operation: 'cancel', requests: ['/slow'], records: 0, status: 'cancelled',
      types: ['run_started', 'attempt_started', 'attempt_result', 'run_finished'],
      attempts: [[backend, version, 'failed', 'CANCELLED']], pages: [] });
    result.push({ mode, operation: 'timeout', requests: ['/slow'], records: 0, status: 'failed',
      types: ['run_started', 'attempt_started', 'attempt_result', 'page_result', 'run_finished'],
      attempts: [[backend, version, 'failed', 'TIMEOUT']], pages: [[backend, 'failed', 'TIMEOUT']] });
    success('session-save', ['/set-session']);
    success('session-restore', [http ? '/read-http-session' : '/read-session']);
  }
  return result;
}

export function checkNative(report, expected, attempt, lock) {
  const { inputs, host, probes, rows } = report;
  assert.deepEqual(Object.keys(report).sort(),
    ['attempt', 'cleanup', 'consumerDependencies', 'consumerNotices', 'host', 'inputs', 'probes', 'rows']);
  assert.deepEqual(Object.keys(host).sort(), ['cpu', 'machine', 'npm', 'os', 'python', 'release', 'runner', 'sqlite']);
  assert.deepEqual(inputs, expected);
  assert.match(report.attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(report.attempt) <= BigInt(attempt));
  assert.equal(lock.platform, inputs.platform);
  if (inputs.platform === 'win32-x64') {
    assert.equal(host.os, 'Windows_NT');
    assert.match(host.release, /^10\.0\.\d+$/);
    assert.equal(host.machine, 'x86_64');
    assert.equal(host.runner, 'Windows-X64');
    assert.equal(host.cpu, 'AMD64');
  } else throw new Error('Unsupported native acceptance target');
  assert.match(host.python, /^Python 3\.11\.\d+$/);
  assert.match(host.npm, /^\d+\.\d+\.\d+$/);
  assert.match(host.sqlite, /^3\.\d+\.\d+$/);
  const builds = {};
  for (const [backend, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    const pin = lock.builds[build];
    builds[backend] = { build, version: pin.version, archive: pin.archive_sha256, launch: true, guard: true };
  }
  assert.deepEqual(probes, builds);
  const timeouts = {};
  const outcomes = rows.map(row => {
    if (row.operation !== 'timeout') return row;
    const { duration_ms, ...outcome } = row;
    const limit = row.mode === 'http' ? 1800 : 15000;
    assert.ok(Number.isSafeInteger(duration_ms) && duration_ms >= limit - 1 && duration_ms < 45000);
    timeouts[row.mode] = duration_ms;
    return outcome;
  });
  assert.deepEqual(outcomes, expectedRows(builds));
  const counts = { cmd: rows.length, powershell: rows.length, sh: rows.length };
  const inspected = { initial: counts, reinstalled: { ...counts } };
  assert.deepEqual(report.cleanup, { remainingProcesses: 0, removed: true, uninstalled: true, inspected });
  return { inputs, attempt: report.attempt, host, probes, cases: rows.length, timeouts, inspected };
}

export function nativeInputs(head, run, tarball, platform, build, lockBytes, dependencies) {
  return { head, run, platform, node: process.version, build, tests: testsDigest(), lock: sha(lockBytes),
    packageSha256: sha(tarball), dependencies: sha(readFileSync('package-lock.json')), native: dependencies };
}

export function verifyWindows(report, dir, head, run, attempt) {
  const platform = 'win32-x64';
  const lock = readFileSync('browser-locks/' + platform + '.json');
  const pkg = JSON.parse(readFileSync('package.json'));
  const bytes = readFileSync(join(dir, pkg.name + '-' + pkg.version + '.tgz'));
  const deps = JSON.parse(readFileSync('package-lock.json')).packages;
  const native = Object.fromEntries(['better-sqlite3', 'impit-win32-x64-msvc',
    '@crawlee/fs-storage-native-win32-x64-msvc'].map(name => [name, deps['node_modules/' + name].version]));
  return checkNative(report, nativeInputs(head, run, bytes, platform, buildDigest(), lock, native), attempt, JSON.parse(lock));
}
