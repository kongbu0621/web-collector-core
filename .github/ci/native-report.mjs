import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { buildDigest, testsDigest, sha } from './core.mjs';

export const nativeRunTimeoutMs = 120000;
export const slowResponseMs = 45000;
export const nativeTimeoutMs = mode => mode === 'http' ? 1800 : 15000;
export const recoveryIntervalMs = Object.freeze({ resume: 1000, crash: 8000 });

// Admission of the interrupted second attempt calls TimeBudget.check()
// after the first result. Its reservation survives a kill, but finish()
// refunds it on pause. A checkpoint capped at the limit cannot resume.
const reservationMs = operation => operation === 'crash' ? 1000 : 0;

// Each fixture phase finishes exactly one attempt. Attempt durations round
// down, while the cumulative active budget rounds up and excludes pauses.
function checkPhase(duration, elapsed, start = 0) {
  assert.ok(Number.isSafeInteger(elapsed) && elapsed > start && elapsed <= nativeRunTimeoutMs);
  assert.ok(Number.isSafeInteger(duration) && duration >= 0 && duration <= elapsed - start);
}

// Each fresh policy check and its page request both occur inside the
// completed attempt. The fixture observes their gap on one monotonic clock.
function recoveryGap(operation, phase) {
  const gap = phase.robots_to_page_ms;
  assert.ok(Number.isSafeInteger(gap) && gap >= recoveryIntervalMs[operation] - 1 &&
    gap <= phase.duration_ms, 'Invalid native recovery request interval');
  return gap;
}

export function nativeTiming(mode, operation, phase) {
  const { duration_ms, elapsed_ms, before_resume } = phase;
  const timing = { duration_ms, elapsed_ms };
  const recovery = operation === 'resume' || operation === 'crash';
  if (recovery) {
    assert.ok(before_resume);
    const { duration_ms: first, elapsed_ms: checkpoint } = before_resume;
    checkPhase(first, checkpoint);
    assert.ok(checkpoint >= first + reservationMs(operation), 'Missing native crash reservation');
    timing.before_resume = { duration_ms: first, elapsed_ms: checkpoint,
      robots_to_page_ms: recoveryGap(operation, before_resume) };
  }
  checkPhase(duration_ms, elapsed_ms, timing.before_resume?.elapsed_ms);
  if (recovery) timing.robots_to_page_ms = recoveryGap(operation, phase);
  if (operation === 'timeout') {
    checkTimeout(mode, duration_ms);
  }
  return timing;
}

export function installedDigest(root) {
  const files = readdirSync(join(root, 'dist'), { recursive: true, withFileTypes: true })
    .filter(e => !e.isDirectory()).map(e => {
      assert.ok(e.isFile());
      return relative(root, join(e.parentPath, e.name)).split(sep).join('/');
    }).sort();
  assert.ok(files.includes('dist/index.js'));
  return sha(JSON.stringify(files.map(file => [file, sha(readFileSync(join(root, file)))])));
}

// These fixtures have no retries or rate limits. A failed slow page ends
// the queue normally, whereas cancellation stops the run without a page.
export function expectedNativeEnding(mode, operation) {
  if (operation === 'cancel') return {
    status: 'cancelled', lifecycle_state: 'cancelled', coverage: 'unknown', stop_reason: 'caller_cancelled', resumable: false,
    failure: { code: 'CANCELLED', stage: 'runtime', retryable: false, retry_after_ms: null },
  };
  if (operation === 'timeout') return {
    status: 'failed', lifecycle_state: 'failed', coverage: 'unknown', stop_reason: 'page_failures', resumable: false,
    failure: { code: 'TIMEOUT', stage: mode === 'http' ? 'http' : 'browser', retryable: mode === 'http', retry_after_ms: null },
  };
  return {
    status: 'success', lifecycle_state: 'completed', coverage: 'complete', stop_reason: 'queue_exhausted', resumable: false,
    ...(operation === 'resume' && { pause: {
      status: null, lifecycle_state: 'paused', coverage: 'unknown', stop_reason: 'caller_paused', resumable: true,
    } }),
  };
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
        pages: requests.map(() => [backend, 'success', null]), records: requests.length, ...expectedNativeEnding(mode, operation) });
    }
    const path = http ? '/ok' : '/dynamic';
    const pair = [path + '?a', path + '?b'];
    if (http) {
      success('cli', ['/ok']);
      success('python', ['/ok']);
      success('crash', pair, 'attempt_started');
    }
    success('resume', pair, 'run_paused');
    result.push({ mode, operation: 'cancel', requests: ['/slow'], records: 0, ...expectedNativeEnding(mode, 'cancel'),
      types: ['run_started', 'attempt_started', 'attempt_result', 'run_finished'],
      attempts: [[backend, version, 'failed', 'CANCELLED']], pages: [] });
    result.push({ mode, operation: 'timeout', requests: ['/slow'], records: 0, ...expectedNativeEnding(mode, 'timeout'),
      types: ['run_started', 'attempt_started', 'attempt_result', 'page_result', 'run_finished'],
      attempts: [[backend, version, 'failed', 'TIMEOUT']], pages: [[backend, 'failed', 'TIMEOUT']] });
    success('session-save', ['/set-session']);
    success('session-restore', [http ? '/read-http-session' : '/read-session']);
  }
  return result;
}

export function checkWindowsHost(host) {
  assert.equal(host.os, 'Windows_NT');
  assert.match(host.release, /^10\.0\.[1-9]\d*$/);
  assert.equal(host.machine, 'x86_64');
  assert.equal(host.runner, 'Windows-X64');
  assert.equal(host.cpu, 'AMD64');
  assert.match(host.python, /^Python 3\.11\.(?:0|[1-9]\d*)$/);
  assert.match(host.npm, /^[1-9]\d*(?:\.(?:0|[1-9]\d*)){2}$/);
  assert.match(host.sqlite, /^3(?:\.(?:0|[1-9]\d*)){2}$/);
}

export function checkTimeout(mode, duration_ms) {
  const limit = nativeTimeoutMs(mode);
  assert.ok(Number.isSafeInteger(duration_ms) && duration_ms >= limit - 1 && duration_ms < slowResponseMs);
}

export function windowsNative(deps) {
  return Object.fromEntries(['better-sqlite3', 'impit-win32-x64-msvc',
    '@crawlee/fs-storage-native-win32-x64-msvc'].map(name => [name, deps['node_modules/' + name].version]));
}

export function checkNativeRows(rows, probes) {
  const timeouts = {};
  const expected = expectedRows(probes);
  assert.ok(Array.isArray(rows) && rows.length === expected.length);
  for (const [i, outcome] of expected.entries()) {
    const timing = nativeTiming(outcome.mode, outcome.operation, rows[i]);
    assert.deepEqual(rows[i], { ...outcome, ...timing });
    if (outcome.operation === 'timeout') timeouts[outcome.mode] = timing.duration_ms;
  }
  return timeouts;
}

// exercise() awaits each operation in order. A summary has only the plan.
// Raw replay also has a floored attempt time and a rounded-up active
// budget for each phase. They overlap, so use the larger lower bound.
export function serialNativeMs(rows) {
  let total = 0;
  for (const row of rows) {
    if (row.duration_ms !== undefined) {
      const prior = row.before_resume;
      if (prior) total += Math.max(prior.duration_ms, prior.elapsed_ms - reservationMs(row.operation) - 1);
      // The resumed clock starts at the stored integer checkpoint.
      const elapsed = row.elapsed_ms - (prior?.elapsed_ms ?? 0);
      total += Math.max(row.duration_ms, elapsed - 1);
    } else if (row.operation === 'timeout') {
      total += nativeTimeoutMs(row.mode) - 1;
    } else if (row.operation === 'resume' || row.operation === 'crash') {
      total += 2 * (recoveryIntervalMs[row.operation] - 1);
    }
  }
  return total;
}

export function checkNative(report, expected, attempt, lock) {
  const { inputs, host, probes, rows } = report;
  assert.deepEqual(Object.keys(report).sort(), ['attempt', 'cleanup', 'consumerDependencies', 'consumerNotices', 'host', 'inputs', 'probes', 'rows']);
  assert.deepEqual(Object.keys(host).sort(), ['cpu', 'machine', 'npm', 'os', 'python', 'release', 'runner', 'sqlite']);
  assert.deepEqual(inputs, expected);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.match(report.attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(report.attempt) <= BigInt(attempt));
  assert.equal(lock.platform, inputs.platform);
  assert.equal(inputs.platform, 'win32-x64', 'Unsupported native acceptance target');
  checkWindowsHost(host);
  const builds = {};
  for (const [backend, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    const pin = lock.builds[build];
    builds[backend] = { build, version: pin.version, archive: pin.archive_sha256, launch: true, guard: true };
  }
  assert.deepEqual(probes, builds);
  const timeouts = checkNativeRows(rows, builds);
  const counts = { cmd: rows.length, powershell: rows.length, sh: rows.length };
  const inspected = { initial: counts, reinstalled: { ...counts } };
  assert.deepEqual(report.cleanup, { remainingProcesses: 0, removed: true, uninstalled: true, inspected });
  return { inputs, attempt: report.attempt, host, probes, cases: rows.length, timeouts, inspected };
}

export function nativeInputs(head, run, tarball, platform, build, lockBytes, dependencies) {
  return { head, run, platform, node: process.version, build, tests: testsDigest(), lock: sha(lockBytes),
    packageSha256: sha(tarball), dependencies: sha(readFileSync('package-lock.json')), native: dependencies };
}

export function verifyWindows(report, read, head, run, attempt) {
  const platform = 'win32-x64';
  const lock = readFileSync('browser-locks/' + platform + '.json');
  const pkg = JSON.parse(readFileSync('package.json'));
  const bytes = read(pkg.name + '-' + pkg.version + '.tgz');
  const deps = JSON.parse(readFileSync('package-lock.json')).packages;
  const native = windowsNative(deps);
  return checkNative(report, nativeInputs(head, run, bytes, platform, buildDigest(), lock, native), attempt, JSON.parse(lock));
}
