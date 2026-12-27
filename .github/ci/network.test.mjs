import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { checkNetwork, checkObservation } from './network.mjs';
import { evaluate, verify } from './report.mjs';

const sample = (name = 'normal') => JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
  ['-B', 'tests/diagnostics/network-audit.py', name, '{"detail":true}'], { encoding: 'utf8' })).report;

test('A28 retains the observed workload and each sample without child environment or page data', () => {
  const result = sample();
  assert.equal(result.status, 'PASS_SAMPLE');
  assert.deepEqual(result.detail.workload.trimEnd().split('\n').map(line => JSON.parse(line).type),
    ['start', 'round', 'end']);
  assert.equal(result.detail.samples.length, 2);
  assert.equal(result.detail.observed_ns, 500_000_000);
  assert.ok(!JSON.stringify(result).includes('unused'));
  assert.equal(sample('wrong-counts').detail.workload, null);
  assert.equal(sample('external').detail.samples[1].external, 1);
  assert.equal(sample('denied').detail.samples[1].denied, 1);
});

test('A28 cannot pass on a browser report alone or when the audit was skipped', () => {
  const validators = Object.fromEntries(Object.keys(verify('unused')).map(id => [id, () => ({})]));
  const steps = Object.fromEntries(evaluate({}, {}).checks.map(c => [c.id, { outcome: 'success' }]));
  const status = () => evaluate(steps, validators).releaseChecks.find(c => c.id.startsWith('A28')).status;
  assert.equal(status(), 'PASS');
  delete steps.network;
  assert.equal(status(), 'NOT_RUN');
  assert.notEqual(evaluate(steps, validators).ci, 'PASS');
  steps.network = { outcome: 'failure' };
  assert.equal(status(), 'FAIL');
  steps.network = { outcome: 'success' };
  validators.network = () => { throw Error('damaged report'); };
  assert.equal(status(), 'FAIL');
});

test('A28 counts a kernel exit in progress only after terminal confirmation in the same window', () => {
  const result = sample('exiting');
  assert.equal(result.status, 'PASS_SAMPLE');
  assert.equal(result.exited_observations, 2);
  assert.equal(result.process_count, 4);
  assert.equal(result.loopback_observations, 8);
  for (const row of result.detail.samples) {
    assert.equal(row.closing, 1);
    assert.equal(row.confirmed, 1);
  }
  const gone = sample('exiting-gone');
  assert.equal(gone.status, 'PASS_SAMPLE');
  assert.equal(gone.exited_observations, 2);
  assert.ok(gone.detail.samples.every(row => row.closing === 1 && row.confirmed === 1));
  for (const name of ['stuck-exit', 'lost-exit', 'unmarked-exit', 'stat-error']) {
    const denied = sample(name);
    assert.equal(denied.status, 'NOT_PASSED');
    assert.equal(denied.denied_live, 2);
  }
});

test('A28 does not waive a denial on a reused PID or invalid kernel identity', () => {
  for (const name of ['reused-zombie', 'reused-before-exit', 'reused-exit', 'wrong-pid', 'missing-birth', 'files-invalid-flags']) {
    const denied = sample(name);
    assert.equal(denied.status, 'NOT_PASSED', name);
    assert.equal(denied.denied_live, 2, name);
    assert.equal(denied.exited_observations, 0, name);
    assert.ok(denied.detail.samples.every(row => row.denied === 1 && row.confirmed === 0), name);
    assert.ok(denied.detail.samples.every(row => row.closing === Number(name === 'reused-exit')), name);
  }
});

test('A28 follows tasks without a file table to exit and rejects live or ambiguous snapshots', () => {
  const result = sample('files-dropped');
  assert.equal(result.status, 'PASS_SAMPLE');
  assert.equal(result.exited_observations, 2);
  assert.equal(result.process_count, 4);
  assert.equal(result.loopback_observations, 8);
  const check = value => checkObservation({ ...fixture(), observer: JSON.stringify(value) + '\n' });
  result.platform = 'Linux-6.8-x86_64-with-glibc2.39';
  assert.equal(check(result).processes, 4);
  for (const row of result.detail.samples)
    assert.deepEqual(row.retired, [{ pid: 14, birth: 9001, flags: 4194316, threads: 1, fds: 0, terminal: 'zombie' }]);
  for (const change of [
    s => s.retired[0].pid = 10, s => s.retired[0].birth = 0, s => s.retired[0].flags = 0,
    s => s.retired[0].terminal = 'running', s => s.retired[0].fds = 1,
    s => s.retired[0].threads = 2, s => s.retired.push({ ...s.retired[0] }),
    s => s.retired[0].flags = 2 ** 32 + 4, s => s.retired[0].extra = 'unused',
  ]) {
    const edited = structuredClone(result);
    change(edited.detail.samples[0]);
    assert.throws(() => check(edited));
  }
  for (const name of ['files-live', 'files-threads', 'files-unmarked', 'files-stuck'])
    assert.equal(sample(name).status, 'NOT_PASSED', name);
});

function fixture() {
  const result = sample();
  result.platform = 'Linux-6.8-x86_64-with-glibc2.39';
  const count = (local_packets, off4, off6) => ({ local_packets, off4, off6 });
  return { status: 0, elapsed_ns: 510_000_000, uid: 1001, parent: 'net:[1]', namespace: 'net:[2]',
    interfaces: ['lo'], counters: [count(0, 0, 0), count(0, 1, 1), count(40, 1, 1), count(40, 2, 2)],
    observer: JSON.stringify(result) + '\n' };
}

test('A28 requires the full sampling interval including the last exit confirmation', () => {
  const data = fixture();
  const obs = sample('exiting');
  obs.platform = JSON.parse(data.observer).platform;
  const check = (first, last) => {
    obs.detail.samples[0].ns = first;
    obs.detail.samples[1].ns = last;
    return checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
  };
  assert.equal(check(0, 25_000_000).samples, 2);
  assert.equal(check(450_000_000, 475_000_000).samples, 2);
  assert.throws(() => check(0, 24_999_999));
  assert.throws(() => check(450_000_000, 475_000_001));
});

test('A28 requires canonical namespace identities and only the recorded observer fields', () => {
  const data = fixture();
  for (const change of [
    m => m.namespace = 'net:[01]', m => m.parent = 'net:[0]', m => m.extra = true,
    (m, o) => o.platform = 'Linux-6.8-x86_64evil', (m, o) => delete o.limitations,
    (m, o) => o.limitations = '', (m, o) => o.extra = true, (m, o) => o.detail.extra = true,
    (m, o) => o.detail.samples[0].extra = true,
  ]) {
    const m = structuredClone(data), o = JSON.parse(m.observer);
    change(m, o);
    m.observer = JSON.stringify(o) + '\n';
    assert.throws(() => checkObservation(m), undefined, String(change));
  }
});

test('A28 rejects broken controls, off-loopback packets and inconsistent socket samples', () => {
  const data = fixture();
  assert.equal(checkObservation(data).processes, 5);
  for (const change of [
    m => m.uid = 0, m => m.namespace = m.parent, m => m.interfaces.push('eth0'),
    m => m.status = 1, m => m.counters[0].off4++, m => m.counters[1].off6--,
    m => m.counters[2].off4++, m => m.counters[2].off6++, m => m.counters[2].local_packets = 0,
    m => m.counters[3].off6--, m => m.counters.pop(), m => m.observer = m.observer.trim(),
    m => m.observer += m.observer, m => m.elapsed_ns = 499_999_999,
  ]) {
    const edited = structuredClone(data);
    change(edited);
    assert.throws(() => checkObservation(edited));
  }
  for (const change of [
    o => o.code = 1, o => o.status = 'NOT_PASSED', o => o.vendor_credentials_injected = true,
    o => o.platform = 'Linux-aarch64', o => o.loopback_observations++, o => o.process_count--,
    o => o.external_observations++, o => o.denied_live++, o => o.detail.samples[1].external++,
    o => o.detail.samples[0].denied++, o => o.detail.samples[0].pids.push(10),
    o => o.detail.samples.shift(), o => o.detail.samples[1].ns = 0,
    o => o.detail.samples[1].ns = o.detail.observed_ns, o => o.detail.samples[1].local--,
    o => o.detail.samples[1].closing++, o => Object.assign(o.detail.samples[0], { closing: 1, confirmed: 1 }),
    o => o.detail.samples[0].exited++, o => o.pages.stealth = 0,
  ]) {
    const obs = JSON.parse(data.observer);
    change(obs);
    assert.throws(() => checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' }));
  }
});

test('A28 replays all workload rows and binds the exact browser job, run and build', () => {
  const measurement = fixture();
  const expected = { head: 'a'.repeat(40), run: '42', attempt: '2', platform: 'linux-x64',
    node: process.version, build: 'b', browserReport: 'c', lock: 'd', tests: 'e',
    dependencies: 'f', packageSha256: 'g' };
  const report = { inputs: structuredClone(expected), measurement };
  assert.equal(checkNetwork(report, expected, '3').pages.stealth, 4);
  assert.throws(() => checkNetwork({ ...report, extra: true }, expected, '3'));
  assert.throws(() => checkNetwork(report, expected, '1'));
  for (const key of Object.keys(expected)) {
    const other = structuredClone(report);
    other.inputs[key] += '0';
    assert.throws(() => checkNetwork(other, expected, '3'));
  }
  for (const change of [
    s => s.trim(), s => s.split('\n').slice(1).join('\n'), s => s + '\n',
    s => s.replace('"pages":12', '"pages":12.0'), s => s.replace('"pages":12', '"pages":12,"pages":12'),
    s => s.replace('"x64"', '"arm64"'), s => s.replace('"http":4', '"http":3'),
    s => s.replace('"elapsed_ms":110', '"elapsed_ms":501'),
    s => s.replace('"elapsed_ms":110', '"elapsed_ms":99'), s => s.replace(process.version, 'v24.0.0'),
    s => s.replace('"max_browsers":2', '"max_browsers":5'), s => s.replace('"peak":1', '"peak":true'),
  ]) {
    const obs = JSON.parse(measurement.observer);
    const altered = change(obs.detail.workload);
    assert.notEqual(altered, obs.detail.workload);
    obs.detail.workload = altered;
    assert.throws(() => checkObservation({ ...measurement, observer: JSON.stringify(obs) + '\n' }));
  }
});
