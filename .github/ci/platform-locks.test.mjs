import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha } from './evidence.mjs';
import { checkNativeSession, checkNativeTraffic } from './native-cases.mjs';
import { checkNative, expectedRows, serialNativeMs } from './native-report.mjs';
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

test('Windows rejects malformed receipts without publishing unverified input', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'windows-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'windows'));
  for (const invalid of ['private-fixture!', '{"private-fixture":1,"private-fixture":2}', '{"attempt":1e0}']) {
    writeFileSync(join(root, 'windows/windows.json'), invalid);
    const steps = { windows: { outcome: 'success', outputs: { sha256: sha(invalid) } } };
    const result = evaluate(steps, verify(root));
    assert.deepEqual(result.checks.find(c => c.id === 'windows'),
      { id: 'windows', status: 'FAIL', reason: 'Invalid Windows native evidence' });
    assert.ok(!JSON.stringify(result).includes('private-fixture'));
  }
});

const completed = { status: 'success', lifecycle_state: 'completed', coverage: 'complete',
  stop_reason: 'queue_exhausted', resumable: false };
const paused = { status: null, lifecycle_state: 'paused', coverage: 'unknown', stop_reason: 'caller_paused', resumable: true };

function recoveryFixture(operation) {
  const crash = operation === 'crash';
  const base = 'http://127.0.0.1:9090', paths = ['/ok?a', '/ok?b'];
  const hit = url => ({ url, headers: { host: new URL(base).host }, method: 'GET' });
  const interval = crash ? 8000 : 1000;
  const checkpoint = crash ? 9600 : 8600;
  const phases = paths.map((path, i) => {
    const time = 0.25 + i * 2 * interval;
    return [{ ...hit('/robots.txt'), time }, { ...hit(path), time: time + interval }];
  });
  const events = [{ type: 'run_started', data: { source_id: 'fixture' } }];
  for (const [i, path] of paths.entries()) {
    const url = base + path;
    const first = { request_id: sha(JSON.stringify(['fixture', 'GET', url])), backend: 'impit', attempt_count: 1 };
    const attempt = { ...first, attempt_count: crash ? i + 1 : 1 };
    if (i) {
      events.push(crash ? { type: 'attempt_started', data: first }
        : { type: 'run_paused', data: { ...paused, elapsed_ms: 8600, counts: { network_requests: 2 } } });
      events.push({ type: 'run_resumed', data: { elapsed_ms: checkpoint, previous_state: crash ? 'running' : 'paused' } });
    }
    events.push({ type: 'attempt_started', data: attempt },
      { type: 'attempt_result', data: { ...attempt, duration_ms: i ? 8900 : 8600 } },
      { type: 'record_committed', data: { source_id: 'fixture', url } },
      { type: 'page_result', data: { ...attempt, url, final_url: url, record_count: 1, http_status: 200 } });
  }
  events.push({ type: 'run_finished', data: { ...completed, elapsed_ms: checkpoint + 8900, errors: {}, counts: { requested_pages: 2, unique_pages: 2,
    succeeded_pages: 2, failed_pages: 0, pending_pages: 0, records: 2, attempts: crash ? 3 : 2, network_requests: 4 } } });
  return { base, mode: 'http', operation, events, paths, phases };
}

test('Windows binds each recovery phase to its own policy, request and attempt', () => {
  const input = recoveryFixture('crash');
  checkNativeTraffic(input);
  for (const change of [
    p => p[0].shift(), p => p[0].push(p[1].shift()), p => p[1].reverse(),
    p => p[0].unshift(p[0][0]), p => p[1].push({ ...p[1][1], url: '/favicon.ico' }),
    p => p[0][0].method = 'HEAD', p => p[1][1].method = 'POST',
    p => p[1][0].headers.host = 'localhost:9090', p => p[1][1].headers.cookie = 'fixture_session=private-fixture',
    p => p[0][0].headers.cookie = 'fixture_session=private-fixture', p => p[1][1].headers.cookie = 'unexpected',
    p => p[1][0].headers.authorization = 'unexpected', p => p[0][1].headers['proxy-authorization'] = 'unexpected',
    (_, e) => e[5].data.request_id = e[1].data.request_id, (_, e) => e[7].data.attempt_count = 1,
    (_, e) => e[8].data.backend = 'chromium', (_, e) => e[9].data.url = e[3].data.url,
    (_, e) => e[10].data.final_url = e[4].data.url, (_, e) => e[10].data.request_id = e[4].data.request_id,
    (_, e) => e.at(-1).data.counts.network_requests--, (_, e) => e.at(-1).data.counts.attempts--,
  ]) {
    const copy = structuredClone(input);
    change(copy.phases, copy.events);
    assert.throws(() => checkNativeTraffic(copy));
  }
});

test('Native attempts cannot borrow active time from another recovery phase', () => {
  for (const operation of ['resume', 'crash']) {
    const input = recoveryFixture(operation);
    for (const change of [
      e => e[2].data.duration_ms++, e => e[8].data.duration_ms++,
      e => e[6].data.elapsed_ms--, e => e[6].data.elapsed_ms++,
      e => delete e[6].data.elapsed_ms, e => e[8].data.duration_ms = -1,
      e => e[2].data.duration_ms = '8600', e => e.at(-1).data.elapsed_ms--,
      ...(operation === 'resume' ? [e => e[5].data.elapsed_ms++] : []),
    ]) {
      const copy = structuredClone(input);
      change(copy.events);
      assert.throws(() => checkNativeTraffic(copy));
    }
    const interval = operation === 'crash' ? 8000 : 1000;
    const checkpoint = operation === 'crash' ? 9600 : 8600;
    assert.deepEqual(checkNativeTraffic(input), { ...completed, ...(operation === 'resume' && { pause: paused }),
      duration_ms: 8900, elapsed_ms: checkpoint + 8900, robots_to_page_ms: interval,
      before_resume: { duration_ms: 8600, elapsed_ms: checkpoint, robots_to_page_ms: interval } });
  }
});

test('Native recovery covers the observed robots-to-page interval on both attempts', () => {
  for (const operation of ['resume', 'crash']) {
    const interval = operation === 'crash' ? 8000 : 1000;
    for (const i of [0, 1]) {
      const input = recoveryFixture(operation);
      const [robots, page] = input.phases[i];
      const result = input.events[i ? 8 : 2].data;
      for (const invalid of [undefined, NaN, Infinity, -1, '0']) {
        for (const hit of [robots, page]) {
          const original = hit.time;
          hit.time = invalid;
          assert.throws(() => checkNativeTraffic(input));
          hit.time = original;
        }
      }
      // Subtract before flooring. A later server observation raises the
      // lower bound even when the configured minimum was already satisfied.
      for (const gap of [interval - 0.25, interval + 250.75]) {
        page.time = robots.time + gap;
        result.duration_ms = Math.floor(gap);
        const timing = checkNativeTraffic(input);
        assert.equal((i ? timing : timing.before_resume).robots_to_page_ms, Math.floor(gap));
        result.duration_ms--;
        assert.throws(() => checkNativeTraffic(input));
      }
      page.time = robots.time + interval - 1.25;
      assert.throws(() => checkNativeTraffic(input));
    }
    const reversed = recoveryFixture(operation);
    for (const hit of reversed.phases[1]) hit.time -= interval + 1;
    assert.throws(() => checkNativeTraffic(reversed));
  }
});

test('Native recovery distinguishes caller pause, interrupted work and completion', () => {
  const input = recoveryFixture('resume');
  for (const index of [5, 11]) {
    for (const key of Object.keys(completed)) {
      const copy = structuredClone(input);
      copy.events[index].data[key] = (index === 5 ? completed : paused)[key];
      assert.throws(() => checkNativeTraffic(copy), /Unexpected native fixture ending/);
    }
  }
  assert.equal(Object.hasOwn(checkNativeTraffic(recoveryFixture('crash')), 'pause'), false);
});

test('Native slow page timing must fit the run that observed the timeout', () => {
  const base = 'http://127.0.0.1:9090', url = base + '/slow';
  const hit = url => ({ url, headers: { host: new URL(base).host }, method: 'GET' });
  const attempt = { request_id: sha(JSON.stringify(['fixture', 'GET', url])), backend: 'impit', attempt_count: 1 };
  const failure = { code: 'TIMEOUT', stage: 'http', retryable: true, retry_after_ms: null };
  const error = { ...failure, backend: 'impit', attempt_count: 1, message: 'fixture detail' };
  const failed = { status: 'failed', lifecycle_state: 'failed', coverage: 'unknown', stop_reason: 'page_failures', resumable: false };
  const events = [
    { type: 'run_started', data: { source_id: 'fixture' } },
    { type: 'attempt_started', data: attempt },
    { type: 'attempt_result', data: { ...attempt, error: { ...error }, duration_ms: 1801 } },
    { type: 'page_result', data: { ...attempt, url, record_count: 0, error: { ...error },
      validation: 'not_run', http_status: null, final_url: null } },
    { type: 'run_finished', data: { ...failed, elapsed_ms: 1802, errors: { TIMEOUT: 1 }, counts: { requested_pages: 1,
      unique_pages: 1, succeeded_pages: 0, failed_pages: 1, pending_pages: 0, records: 0, attempts: 1, network_requests: 2 } } },
  ];
  const input = { base, mode: 'http', operation: 'timeout', events, paths: ['/slow'], phases: [[hit('/robots.txt'), hit('/slow')]] };
  for (const change of [
    e => e[2].data.duration_ms = 1803, e => delete e[4].data.elapsed_ms,
    e => e[2].data.error.code = 'CANCELLED', e => e[3].data.error.code = 'CANCELLED',
    e => e[4].data.stop_reason = 'TIMEOUT', e => e[3].data.validation = 'valid',
    e => e[3].data.http_status = 407, e => e[3].data.final_url = url,
    e => e[2].data.error.stage = e[3].data.error.stage = 'adapter',
    e => e[2].data.error.retry_after_ms = e[3].data.error.retry_after_ms = 700,
    e => e[2].data.error.retryable = e[3].data.error.retryable = false,
    e => e[2].data.duration_ms = 1798, e => e[4].data.elapsed_ms = 120001,
  ]) {
    const copy = structuredClone(input);
    change(copy.events);
    assert.throws(() => checkNativeTraffic(copy));
  }
  assert.deepEqual(checkNativeTraffic(input), { ...failed, failure, duration_ms: 1801, elapsed_ms: 1802 });
});

function sessionFixture(backend, base, binding) {
  const http = backend === 'impit';
  const cookie = { value: 'private-fixture', domain: '127.0.0.1', path: '/', httpOnly: true,
    ...(http ? { key: 'fixture_session', hostOnly: true, sameSite: 'lax', creation: '2026-01-01T00:00:00.000Z',
      lastAccessed: '2026-01-01T00:00:01.000Z' } : { name: 'fixture_session', sameSite: 'Lax', secure: false, expires: -1 }) };
  const origins = [{ origin: base, localStorage: [{ name: 'fixture_state', value: 'saved' }] }];
  const state = http ? { cookies: { cookies: [cookie] } } : { browser_state: { cookies: [cookie], origins },
    ...(backend === 'camoufox' && { config: { enabled: true }, prefs: { enabled: true } }) };
  return { schema_version: '1', binding, state };
}

test('Native session checks reject changed cookie scopes, storage origins and malformed snapshots privately', () => {
  const base = 'http://127.0.0.1:9090', binding = 'a'.repeat(64);
  for (const backend of ['impit', 'chromium', 'camoufox']) {
    const http = backend === 'impit';
    const snapshot = sessionFixture(backend, base, binding);
    const check = raw => checkNativeSession(Buffer.from(raw), backend, base);
    const reject = raw => assert.throws(() => check(raw), { message: 'Invalid native fixture session' });
    assert.equal(check(JSON.stringify(snapshot)), binding);
    reject('private-fixture');
    reject(JSON.stringify(snapshot).replace('{"schema_version"', '{"binding":"other","schema_version"'));
    for (const mutate of [
      (s, jar) => jar.cookies.push(jar.cookies[0]), (s, jar) => jar.cookies[0].value = 'other',
      (s, jar) => jar.cookies[0].httpOnly = false, (s, jar) => jar.cookies[0].path = '/other',
      (s, jar) => jar.cookies[0].domain = 'localhost', (s, jar) => jar.cookies[0].sameSite = 'none',
      ...(http ? [(s, jar) => jar.cookies[0].hostOnly = false] : [
        (s, jar) => jar.origins[0].origin = 'http://localhost:9090',
        (s, jar) => jar.origins[0].localStorage[0].value = 'other', (s, jar) => jar.origins.push(jar.origins[0]),
      ]),
      ...(backend === 'camoufox' ? [s => delete s.prefs, s => delete s.config] : []),
    ]) {
      const copy = structuredClone(snapshot);
      mutate(copy.state, http ? copy.state.cookies : copy.state.browser_state);
      reject(JSON.stringify(copy));
    }
  }
});

test('Native fixture session stays nonpersistent and scoped to the selected backend', () => {
  const base = 'http://127.0.0.1:9090', binding = 'b'.repeat(64);
  for (const backend of ['impit', 'chromium', 'camoufox']) {
    const http = backend === 'impit';
    const snapshot = sessionFixture(backend, base, binding);
    const check = value => checkNativeSession(Buffer.from(JSON.stringify(value)), backend, base);
    assert.equal(check(snapshot), binding);
    for (const mutate of [
      (s, c) => c.expires = http ? '2038-01-01T00:00:00.000Z' : 2145916800,
      (s, c) => c.secure = true, (s, c) => c.partitionKey = 'https://example.org',
      s => s[http ? 'browser_state' : 'cookies'] = {}, s => s.extra = 'private-fixture',
      ...(http ? [(s, c) => c.maxAge = 3600, (s, c) => delete c.creation, (s, c) => c.lastAccessed = 'invalid'] : [
        (s, c) => delete c.secure, (s, c) => delete c.expires, (s, c) => c._crHasCrossSiteAncestor = false,
        s => s.browser_state.origins = { 0: s.browser_state.origins[0], length: 1 },
        s => s.browser_state.origins[0].localStorage[0].extra = 'private-fixture',
      ]),
      ...(backend === 'camoufox' ? [s => s.prefs = {}, s => s.config = [], s => s.prefs = 'private-fixture',
        s => s.prefs.enabled = {}] : []),
    ]) {
      const copy = structuredClone(snapshot);
      mutate(copy.state, (http ? copy.state.cookies : copy.state.browser_state).cookies[0]);
      assert.throws(() => check(copy), { message: 'Invalid native fixture session' });
    }
  }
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
  const counts = { cmd: 18, powershell: 18, sh: 18 };
  const inspected = { initial: counts, reinstalled: { ...counts } };
  const report = { inputs, attempt: '1', probes, rows: expectedRows(probes),
    consumerDependencies: {}, consumerNotices: {},
    cleanup: { remainingProcesses: 0, removed: true, uninstalled: true, inspected },
    host: { os: 'Windows_NT', release: '10.0.26100', machine: 'x86_64', cpu: 'AMD64',
      runner: 'Windows-X64', python: 'Python 3.11.15', npm: '11.0.0', sqlite: '3.52.0' } };
  assert.equal(serialNativeMs(report.rows), 53_789);
  for (const row of report.rows) {
    row.duration_ms = row.operation === 'timeout' ? (row.mode === 'http' ? 1800 : 15000) : 0;
    row.elapsed_ms = row.duration_ms + 1;
    if (row.operation === 'resume' || row.operation === 'crash') {
      const minimum = row.operation === 'crash' ? 7999 : 999;
      const checkpoint = minimum + (row.operation === 'crash' ? 1000 : 0);
      row.before_resume = { duration_ms: minimum, elapsed_ms: checkpoint, robots_to_page_ms: minimum };
      row.robots_to_page_ms = row.duration_ms = minimum;
      row.elapsed_ms = checkpoint + minimum;
    }
  }
  const check = r => checkNative(r, inputs, '1', lock);
  assert.equal(check(report).cases, 18);
  assert.equal(serialNativeMs(report.rows), 53_792);
  const slower = structuredClone(report);
  for (const row of slower.rows) {
    row.elapsed_ms += 3;
    row.duration_ms++;
    if (row.before_resume) {
      row.before_resume.duration_ms += 2;
      row.before_resume.elapsed_ms += 2;
    }
  }
  assert.equal(check(slower).cases, 18);
  // The 14 single-phase operations each gained 3 ms of active time.
  // The four recovery cases gained 2 ms before resume and 1 ms after.
  assert.equal(serialNativeMs(slower.rows), 53_792 + 14 * 3 + 4 * (2 + 1));
  const serial = (operation, before, after) => {
    const copy = structuredClone(report);
    const row = copy.rows.find(r => r.operation === operation);
    if (row.before_resume) row.before_resume.elapsed_ms += before;
    row.elapsed_ms += before + after;
    assert.equal(check(copy).cases, 18);
    return serialNativeMs(copy.rows) - 53_792;
  };
  assert.equal(serial('cli', 0, 59_999), 59_999);
  assert.equal(serial('resume', 1, 1), 0);
  assert.equal(serial('resume', 2, 1), 1);
  assert.equal(serial('resume', 1, 2), 1);
  // The checkpoint includes the reservation, even with no other overhead.
  // Moving the cumulative total by the same amount keeps phase two intact.
  for (const delta of [-1000, -999, -1]) assert.throws(() => serial('crash', delta, 0), /reservation/);
  assert.equal(serial('crash', 1, 1), 0);
  assert.equal(serial('crash', 2, 1), 1);
  assert.equal(serial('crash', 1, 2), 1);
  assert.equal(serial('crash', 3, 5), 6);
  assert.deepEqual(check(report).inspected, inspected);
  for (const phase of ['initial', 'reinstalled']) {
    for (const launcher of Object.keys(counts)) {
      for (const value of [undefined, 0, 17, 19, '18', true]) {
        const copy = structuredClone(report);
        if (value === undefined) delete copy.cleanup.inspected[phase][launcher];
        else copy.cleanup.inspected[phase][launcher] = value;
        assert.throws(() => check(copy));
      }
    }
  }
  for (const [i, row] of report.rows.entries()) {
    if (row.before_resume) {
      for (const change of [
        r => delete r.before_resume, r => r.before_resume.duration_ms++, r => r.duration_ms++,
        r => r.before_resume.elapsed_ms = String(r.before_resume.elapsed_ms), r => r.before_resume.elapsed_ms++,
        r => r.before_resume.extra = true, r => r.before_resume.duration_ms = -1,
        r => r.elapsed_ms = String(r.elapsed_ms), r => r.elapsed_ms = 120001, r => r.elapsed_ms--,
      ]) {
        const copy = structuredClone(report);
        change(copy.rows[i]);
        assert.throws(() => check(copy));
      }
      for (const first of [true, false]) {
        const gap = row.robots_to_page_ms;
        for (const value of [undefined, null, false, String(gap), gap - 1, gap + 0.5, gap + 1]) {
          const copy = structuredClone(report);
          const phase = first ? copy.rows[i].before_resume : copy.rows[i];
          if (value === undefined) delete phase.robots_to_page_ms;
          else phase.robots_to_page_ms = value;
          assert.throws(() => check(copy));
        }
      }
    }
    if (row.operation !== 'timeout') continue;
    const limit = row.duration_ms;
    for (const [duration_ms, elapsed_ms] of [[limit - 1, limit - 1], [44999, 45000], [44999, 120000]]) {
      const copy = structuredClone(report);
      Object.assign(copy.rows[i], { duration_ms, elapsed_ms });
      assert.equal(check(copy).timeouts[row.mode], duration_ms);
    }
    for (const elapsed of [limit - 1, limit + 0.5, String(limit), null, undefined, 120001, Infinity]) {
      const copy = structuredClone(report);
      copy.rows[i].elapsed_ms = elapsed;
      assert.throws(() => check(copy));
    }
  }
  assert.equal(checkNative(report, inputs, '2', lock).attempt, '1');
  for (const attempt of ['01', '1.0', ' 1', '+1', 1, true])
    assert.throws(() => checkNative(report, inputs, attempt, lock));
  for (const name of Object.keys(inputs)) {
    const copy = structuredClone(report);
    copy.inputs[name] += '1';
    assert.throws(() => check(copy));
  }
  for (const change of [
    r => r.status = 'FAIL', r => r.host.extra = 'private-fixture', r => delete r.consumerDependencies, r => delete r.consumerNotices,
    r => r.host.python = 'Python 3.11.09', r => r.host.npm = '011.0.0', r => r.host.sqlite = '3.052.0',
    r => r.host.release = '10.0.026100', r => r.attempt = '01', r => r.attempt = 1,
    r => r.attempt = '2', r => r.host.cpu = 'ARM64', r => r.host.machine = 'aarch64',
    r => r.host.os = 'Linux', r => r.host.runner = 'Linux-X64', r => r.host.release = '',
    r => r.probes.camoufox.guard = false, r => r.probes.chromium.launch = false,
    r => r.rows.pop(), r => r.rows.push(r.rows[0]), r => r.rows[0] = r.rows[1],
    r => r.rows[2].types.splice(5, 1), r => r.rows[3].requests.reverse(),
    r => r.rows[4].status = 'success', r => r.rows[5].pages[0][2] = 'CANCELLED',
    r => r.rows[0].coverage = 'unknown', r => r.rows[2].pause = paused, r => delete r.rows[3].pause,
    r => r.rows[4].failure.stage = 'browser', r => r.rows[4].stop_reason = 'caller_paused',
    r => r.rows[10].failure.stage = 'http', r => r.rows[15].failure.retryable = true,
    r => r.rows[5].failure.message = 'fixture detail', r => r.rows[5].stop_reason = 'TIMEOUT',
    r => r.rows[8].attempts[0][0] = 'impit', r => r.rows[13].attempts[0][1] = 'unknown',
    r => delete r.rows[5].duration_ms, r => r.rows[5].duration_ms = 1798, r => delete r.rows[10].elapsed_ms,
    r => r.rows[4].before_resume = r.rows[3].before_resume, r => r.rows[10].duration_ms = 1800,
    r => r.rows[0].robots_to_page_ms = 0,
    r => r.rows[0].duration_ms = 2, r => r.rows[4].elapsed_ms = 0, r => delete r.rows[6].duration_ms,
    r => Object.assign(r.rows[15], { duration_ms: 45000, elapsed_ms: 45001 }),
    r => r.rows[15].requests = [], r => r.rows[15].attempts[0][1] = null,
    r => delete r.cleanup.uninstalled, r => r.cleanup.remainingProcesses++, r => r.cleanup.removed = false,
    r => delete r.cleanup.inspected, r => r.cleanup.inspected.initial = 18, r => r.cleanup.inspected.reinstalled.extra = 1,
    r => delete r.cleanup.inspected.reinstalled, r => r.cleanup.inspected.reinstalled = '18',
    r => r.cleanup.inspected.extra = true,
    r => r.ids = [], r => r.history = [], r => r.host.history = [],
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
    for (const bad of ['c:alias', 'dir/name:stream', 'COM1.txt', 'AUX', 'dot.', 'space ', dll.toUpperCase(),
      dll + '/child', dll.toUpperCase() + '/nested/file', ...(build === 'camoufox' ? ['Version.JSON', 'VERSION.json/child'] : [])]) {
      const copy = structuredClone(lock);
      copy.builds[build].files[bad] = '0'.repeat(64);
      assert.throws(() => validateBuild(copy, build), bad);
    }
    const copy = structuredClone(lock);
    copy.builds[build].version += '.';
    assert.throws(() => validateBuild(copy, build));
    copy.builds[build].version = lock.builds[build].version;
    delete copy.builds[build].files[dll];
    assert.throws(() => validateBuild(copy, build));
  }
  lock.builds['camoufox-alias'] = lock.builds['chromium-headless'];
  assert.throws(() => validateBuild(lock, 'camoufox-alias'));
  lock.builds.camoufox.files['version.json'] = '0'.repeat(64);
  validateBuild(lock, 'camoufox');
});

test('GX10 P1 archives and executables are distinct from both release platforms', () => {
  const lock = JSON.parse(readFileSync('browser-locks/linux-arm64.json'));
  const reference = JSON.parse(readFileSync('browsers.lock.json'));
  const windows = JSON.parse(readFileSync('browser-locks/win32-x64.json'));
  assert.equal(lock.platform, 'linux-arm64');
  // The smoke validator may only accept an ARM64 workload on the actual
  // native host. Its output can never satisfy the Linux x64 A28 verifier.
  const sample = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', 'tests/diagnostics/network-audit.py', 'normal', JSON.stringify({ start: { arch: 'arm64' } })],
    { encoding: 'utf8' })).report;
  assert.equal(sample.status, process.platform === 'linux' && process.arch === 'arm64' ? 'PASS_SAMPLE' : 'NOT_PASSED');
  assert.ok(JSON.parse(readFileSync('package.json')).files.includes('browser-locks/linux-arm64.json'));
  const files = { 'chromium-full': 'chrome', 'chromium-headless': 'headless_shell', camoufox: 'camoufox-bin' };
  assert.deepEqual(Object.keys(lock.builds).sort(), Object.keys(files).sort());
  const hashes = new Set();
  for (const [name, executable] of Object.entries(files)) {
    const build = lock.builds[name];
    validateBuild(lock, name);
    assert.equal(build.executable, executable);
    assert.match(build.url, /^https:\/\/.*arm64\.zip$/);
    assert.match(build.archive_sha256, /^[a-f0-9]{64}$/);
    hashes.add(build.archive_sha256);
    for (const other of [windows, reference]) {
      assert.equal(build.version, other.builds[name].version);
      assert.notEqual(build.archive_sha256, other.builds[name].archive_sha256);
    }
  }
  assert.equal(hashes.size, 3);
  assert.match(lock.builds.camoufox.files['libxul.so'], /^[a-f0-9]{64}$/);
});

test('Windows installer and runtime agree on build names and normalized cache paths', async t => {
  const { browserFiles } = await import('../../dist/backends/browser-files.js');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'windows-lock-'));
  const manifest = join(directory, 'manifest.json');
  const files = {};
  for (const name of ['chrome-headless-shell.exe', 'libEGL.dll', 'libGLESv2.dll']) {
    writeFileSync(join(directory, name), name, { mode: 0o700 });
    files[name] = createHash('sha256').update(name).digest('hex');
  }
  const properties = Object.getOwnPropertyDescriptors(process);
  t.after(() => {
    for (const key of ['platform', 'arch']) Object.defineProperty(process, key, properties[key]);
    rmSync(directory, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
  for (const [backend, build, version, valid] of [
    ['chromium', 'chromium-headless', '1.2', true],
    ['chromium', 'chromium-headless', '1.2.', false],
    ['chromium', 'chromium-other', '1.2', false],
    ['camoufox', 'camoufox-other', '1.2', false],
  ]) {
    const lock = { schema_version: '1', platform: 'win32-x64',
      builds: { [build]: { version, executable: 'chrome-headless-shell.exe', files } } };
    writeFileSync(manifest, JSON.stringify({ schema_version: '1', [backend]: { build, directory } }));
    const resolve = () => browserFiles(manifest, backend, JSON.stringify(lock));
    if (valid) {
      validateBuild(lock, build);
      assert.equal((await resolve()).version, version);
    } else {
      await assert.rejects(resolve(), { code: 'CAPABILITY_UNAVAILABLE' });
      assert.throws(() => validateBuild(lock, build));
    }
  }
});

test('Windows Camoufox revalidates only unchanged private helper bytes after launch', async t => {
  // Simulate only the NTFS timestamp observation. Reads, identity and the
  // locked bytes are real. The actual change is exercised on windows-2025.
  const { browserFiles } = await import('../../dist/backends/browser-files.js');
  const fs = (await import('node:fs')).default;
  const fsp = (await import('node:fs/promises')).default;
  const { createHash } = await import('node:crypto');
  const { syncBuiltinESMExports } = await import('node:module');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = fs.mkdtempSync(join(tmpdir(), 'browser-check-'));
  const manifest = join(directory, 'manifest.json');
  const helper = 'private_browsing.exe', files = {};
  for (const name of ['camoufox.exe', 'xul.dll', 'mozglue.dll', helper]) {
    files[name] = createHash('sha256').update(name).digest('hex');
    fs.writeFileSync(join(directory, name), name, { mode: 0o700 });
  }
  fs.writeFileSync(manifest, JSON.stringify({ schema_version: '1', camoufox: { build: 'camoufox', directory } }));
  const lock = JSON.stringify({ schema_version: '1', platform: 'win32-x64',
    builds: { camoufox: { version: '1', executable: 'camoufox.exe', files } } });
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  const arch = Object.getOwnPropertyDescriptor(process, 'arch');
  const { lstat } = fsp, { readSync, lstatSync } = fs;
  t.after(() => {
    Object.defineProperty(process, 'platform', previous);
    Object.defineProperty(process, 'arch', arch);
    Object.assign(fs, { readSync, lstatSync });
    fsp.lstat = lstat;
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
  let changed = helper, field = 'ctimeNs';
  function earlier(info) {
    info.ctimeNs -= 1n;
    if (field !== 'ctimeNs') info[field] -= 1n;
  }
  fsp.lstat = async (path, ...args) => {
    const info = await lstat(path, ...args);
    if (path === join(directory, changed)) earlier(info);
    return info;
  };
  syncBuiltinESMExports();
  // Change timestamps only after the first full inventory has been checked.
  let phase = 'initial';
  fs.lstatSync = (path, ...args) => {
    const info = lstatSync(path, ...args);
    if (phase === 'initial' && path === join(directory, changed)) earlier(info);
    return info;
  };
  syncBuiltinESMExports();
  async function revision() {
    phase = 'initial';
    const files = await browserFiles(manifest, 'camoufox', lock);
    phase = 'launched';
    return files;
  }
  let inventory = await revision();
  assert.throws(() => inventory.recheck());
  inventory.recheck('after-launch');
  inventory.recheck();
  changed = 'xul.dll';
  inventory = await revision();
  assert.throws(() => inventory.recheck('after-launch'));
  changed = helper;
  for (field of ['ino', 'size', 'mtimeNs', 'mode', 'birthtimeNs', 'nlink', 'uid', 'gid']) {
    inventory = await revision();
    assert.throws(() => inventory.recheck('after-launch'), field);
  }
  field = 'ctimeNs';
  for (const issue of ['corrupt', 'short', 'replace']) {
    inventory = await revision();
    let called = false;
    fs.readSync = (fd, bytes, ...args) => {
      called = true;
      if (issue === 'short') return 0;
      const count = readSync(fd, bytes, ...args);
      if (issue === 'corrupt') bytes[0] ^= 1;
      if (issue === 'replace') {
        const file = join(directory, helper);
        fs.renameSync(file, file + '.old');
        fs.writeFileSync(file, helper);
      }
      return count;
    };
    syncBuiltinESMExports();
    assert.throws(() => inventory.recheck('after-launch'), issue);
    assert.ok(called);
    fs.readSync = readSync;
    syncBuiltinESMExports();
  }
});
