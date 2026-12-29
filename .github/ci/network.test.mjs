import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkNetwork, checkObservation, readMeasurement } from './network.mjs';
import { evaluate, verify } from './report.mjs';
import { fixture, sample } from './network-fixture.mjs';

test('A28 retains the observed workload and each sample without child environment or page data', () => {
  const result = sample();
  assert.equal(result.status, 'PASS_SAMPLE');
  assert.deepEqual(result.detail.workload.trimEnd().split('\n').map(line => JSON.parse(line).type),
    ['start', 'round', 'end']);
  assert.equal(result.detail.samples.length, 2);
  assert.equal(result.detail.root_pid, 10);
  assert.equal(result.detail.observed_ns, 500_000_000);
  assert.ok(!JSON.stringify(result).includes('unused'));
  assert.equal(sample('wrong-counts').detail.workload, null);
  assert.equal(sample('external').detail.samples[1].external, 1);
  assert.equal(sample('denied').detail.samples[1].denied, 1);
});

test('A28 retains safe failure diagnostics without archiving unexpected text', () => {
  const data = fixture();
  const encode = m => Buffer.from(JSON.stringify(m));
  for (const name of ['wrong-counts', 'external', 'denied', 'files-stuck', 'nonzero']) {
    const obs = sample(name);
    obs.platform = JSON.parse(data.observer).platform;
    if (name === 'nonzero') obs.code = -9;
    const failed = { ...data, status: 1, observer: JSON.stringify(obs) + '\n' };
    assert.deepEqual(readMeasurement(encode(failed)), failed);
    assert.throws(() => checkObservation(failed));
  }
  const marker = 'private-fixture-value';
  for (const change of [
    m => m.counters[1].off4 = marker, (m, o) => o.platform = marker, (m, o) => o.code = marker,
    (m, o) => o.detail.workload = marker, (m, o) => o.detail.samples[0].pids.push(marker),
    (m, o) => o.detail.samples[0].local = marker, (m, o) => o.detail.samples[0].retired.push({
      pid: 42, birth: 10, flags: 4, threads: 1, fds: 0, terminal: marker }),
  ]) {
    const m = structuredClone(data), obs = JSON.parse(m.observer);
    change(m, obs);
    m.observer = JSON.stringify(obs) + '\n';
    assert.throws(() => readMeasurement(encode(m)), { message: 'Malformed A28 diagnostics' });
  }
  assert.throws(() => readMeasurement(Buffer.from(marker)), { message: 'Malformed A28 diagnostics' });
});

test('A28 isolated workload failures retain counters without an unreplayable stream', () => {
  const data = fixture();
  const options = { audit_node: process.version };
  const valid = sample('normal', options);
  assert.equal(valid.status, 'PASS_SAMPLE');
  const { versions } = JSON.parse(valid.detail.workload.split('\n')[0]);
  assert.equal(sample('crlf').status, 'PASS_SAMPLE'); // portable local probe
  for (const obs of [
    sample('crlf', options),
    sample('normal', { ...options, start: { versions: { ...versions, node: 'v24.0.0' } } }),
    sample('normal', { ...options, start: { arch: 'arm64' } }),
  ]) {
    assert.equal(obs.status, 'NOT_PASSED');
    assert.deepEqual(obs.pages, {});
    assert.equal(obs.detail.workload, null);
    assert.equal(obs.loopback_observations, valid.loopback_observations);
    obs.platform = JSON.parse(data.observer).platform;
    const failed = { ...data, status: 1, observer: JSON.stringify(obs) + '\n' };
    assert.deepEqual(readMeasurement(Buffer.from(JSON.stringify(failed))), failed);
    assert.throws(() => checkObservation(failed));
  }
});

test('A28 permits a missing tree only when the workload has exited at the last poll', () => {
  const data = fixture();
  for (const [name, index, exited] of [['tree-gap', 0, false], ['tree-exit', 1, true]]) {
    const obs = sample(name);
    const gap = obs.detail.samples[index];
    assert.equal(obs.sample_count, 2);
    assert.deepEqual(gap.pids, []);
    assert.equal(gap.exited, 0);
    assert.equal(obs.loopback_observations, 5);
    assert.equal(obs.status, exited ? 'PASS_SAMPLE' : 'NOT_PASSED');
    assert.equal(obs.denied_live, exited ? 0 : 1);
    assert.equal(gap.denied, obs.denied_live);
    // Relabelling a gap and its aggregate counters cannot make it a sample.
    obs.platform = JSON.parse(data.observer).platform;
    obs.status = 'PASS_SAMPLE';
    obs.denied_live = gap.denied = 0;
    const verify = () => checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
    if (exited) assert.equal(verify().samples, 2);
    else assert.throws(verify, /Missing A28 process tree/);
  }
});

test('A28 requires one possible workload parent across all fully identified samples', () => {
  const data = fixture();
  const check = (...rows) => {
    const obs = JSON.parse(data.observer);
    obs.detail.root_pid = 5;
    const model = obs.detail.samples[0];
    obs.detail.samples = rows.map(({ pids = [], retired = [], exited = retired.length, closing = 0 }, i) => ({
      ...model, ns: 110_000_000 + i * 25_000_000, pids, retired, exited, closing, confirmed: closing, local: pids.length,
    }));
    obs.sample_count = rows.length;
    obs.process_count = new Set(obs.detail.samples.flatMap(row => row.pids)).size;
    obs.loopback_observations = obs.detail.samples.reduce((n, row) => n + row.local, 0);
    obs.exited_observations = obs.detail.samples.reduce((n, row) => n + row.exited, 0);
    return checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
  };
  const retire = (pid, birth = 17) => ({ retired: [{ pid, birth, flags: 4, threads: 1, fds: 0, terminal: 'gone' }] });
  const a = { pids: [3, 4, 5] }, b = { pids: [5, 6] };
  // Pairwise overlap is insufficient. PID 5 can be the parent only if
  // every complete enumeration can refer to that same task.
  assert.throws(() => check(a, b, { pids: [3, 6] }), /Missing A28 workload parent/);
  assert.throws(() => check(a, b, retire(6)), /Missing A28 workload parent/);
  assert.throws(() => check(a, b, retire(5), b), /parent resumed/);
  assert.throws(() => check(a, b, retire(5), retire(5, 18)), /parent identity changed/);
  assert.throws(() => check(a, { exited: 1, closing: 1 }, b), /Missing A28 workload parent/);
  assert.throws(() => check(a, b, { pids: [1, 5] }));
  assert.throws(() => check(a, b, { ...retire(1), pids: [5] }));
  for (const last of [b, {}, { exited: 1 }, retire(5), { ...retire(6), exited: 2 }])
    assert.equal(check(a, b, last).processes, 4);
  assert.equal(check(a, b, retire(5), retire(5)).processes, 4);
  assert.equal(check(a, b, { ...retire(6), pids: [5] }, b).processes, 4);
});

test('A28 never substitutes surviving descendants for an unobserved workload parent', () => {
  const data = fixture();
  const replay = obs => checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
  for (const at of [0, 1]) {
    for (const state of ['gone', 'zombie', 'after-read']) {
      const obs = sample('parent-gap', { at, state });
      const gap = obs.detail.samples[at];
      assert.equal(obs.detail.root_pid, 10);
      assert.deepEqual(gap.pids, [11, 12, 13, 14]);
      assert.equal(gap.exited, 1);
      assert.equal(obs.status, at ? 'PASS_SAMPLE' : 'NOT_PASSED');
      assert.equal(obs.denied_live, at ? 0 : 1);
      assert.equal(gap.denied, obs.denied_live);
      obs.platform = JSON.parse(data.observer).platform;
      obs.status = 'PASS_SAMPLE';
      obs.denied_live = gap.denied = 0;
      if (at) assert.equal(replay(obs).processes, 5);
      else assert.throws(() => replay(obs), /Missing A28 workload parent/);
    }
  }
  for (const pid of [undefined, null, '10', 0, 1, 10.5, 99]) {
    const obs = JSON.parse(data.observer);
    obs.detail.root_pid = pid;
    assert.throws(() => replay(obs));
  }
});

test('A28 confirms the exact workload parent is reaped before inspecting retired tasks', () => {
  const data = fixture();
  for (const [at, terminal, births, valid] of [
    [[1], 'gone', [17, 17], true], [[0, 1], 'gone', [17, 17], true],
    [[0], 'gone', [17, 17], false], [[1], 'zombie', [17, 17], false],
    [[0, 1], 'gone', [17, 18], false],
  ]) {
    const obs = sample('parent-retired', { at, terminal, births, first_ns: 110_000_000 });
    assert.equal(obs.status, valid ? 'PASS_SAMPLE' : 'NOT_PASSED');
    assert.equal(obs.denied_live > 0, !valid);
    for (const i of at) assert.equal(obs.detail.samples[i].retired[0].pid, obs.detail.root_pid);
    obs.platform = JSON.parse(data.observer).platform;
    obs.status = 'PASS_SAMPLE';
    obs.denied_live = 0;
    const replay = () => checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
    if (valid) assert.equal(replay().samples, 2);
    else assert.throws(replay, /A28 workload parent/);
  }
});

test('A28 stops crediting workload time at the first observation of parent exit', () => {
  const data = fixture();
  const { platform, detail } = JSON.parse(data.observer);
  for (const [name, options, first] of [
    ['tree-exit', {}],
    ['parent-gap', { at: 1, state: 'gone' }],
    ['parent-gap', { at: 1, state: 'zombie' }],
    ['parent-gap', { at: 1, state: 'after-read' }],
    ['parent-retired', { at: [1] }],
    ['parent-retired', { at: [0, 1] }, true],
  ]) {
    for (const delta of [-1, 0, 1]) {
      const timing = first ? { first_ns: 110_000_000 + delta } : { extra_ns: -140_000_000 + delta };
      const obs = sample(name, { ...options, ...timing });
      assert.equal(obs.detail.samples[first ? 0 : 1].ns, 110_000_000 + delta);
      assert.equal(obs.status, delta < 0 ? 'NOT_PASSED' : 'PASS_SAMPLE');
      assert.equal(obs.detail.workload, delta < 0 ? null : detail.workload);
      assert.equal(obs.denied_live, 0);
      // Restore the otherwise valid log and counters to test replay independently.
      obs.platform = platform;
      obs.status = 'PASS_SAMPLE';
      obs.detail.workload = detail.workload;
      obs.pages = { http: 4, browser: 4, stealth: 4 };
      const replay = () => checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
      if (delta < 0) assert.throws(replay, /outlasted its parent/);
      else assert.equal(replay().samples, 2);
    }
  }
  // A live parent can still write the final row during the last interval.
  for (const name of ['normal', 'exiting', 'files-dropped']) {
    const obs = sample(name, { end_ms: 500 });
    assert.equal(obs.status, 'PASS_SAMPLE');
    obs.platform = platform;
    assert.equal(checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' }).samples, 2);
  }
});

test('A28 kernel counters and observer metadata require integer JSON tokens', () => {
  const m = fixture();
  const original = JSON.stringify(m);
  const update = (field, value, replacement) => {
    const edited = original.replace('"' + field + '":' + value, '"' + field + '":' + replacement);
    assert.notEqual(edited, original);
    return Buffer.from(edited);
  };
  for (const [field, value, text] of [
    ['status', 0, '-0'], ['status', 0, '0.0'], ['uid', 1001, '1001.0'],
    ['elapsed_ns', m.elapsed_ns, '51e7'], ['local_packets', 40, '4e1'],
    ['off4', 1, '1.0'], ['off6', 1, '1e0'],
  ]) assert.throws(() => readMeasurement(update(field, value, text)), /Malformed A28 diagnostics/, field);
  assert.equal(readMeasurement(update('status', 0, '-9')).status, -9);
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

test('A28 distinguishes reaped zombies from reused PIDs during all exit confirmations', () => {
  for (const name of ['reaped-zombie', 'reaped-exit', 'files-reaped']) {
    const result = sample(name);
    assert.equal(result.status, 'PASS_SAMPLE', name);
    assert.equal(result.denied_live, 0);
    assert.equal(result.exited_observations, 2);
    assert.equal(result.process_count, 4);
    assert.equal(result.loopback_observations, 8);
    for (const row of result.detail.samples) {
      assert.equal(row.confirmed, Number(name === 'reaped-exit'));
      if (name === 'files-reaped') assert.equal(row.retired[0].terminal, 'gone');
    }
  }
  const reused = sample('files-reused');
  assert.equal(reused.status, 'NOT_PASSED');
  assert.equal(reused.denied_live, 2);
  assert.ok(reused.detail.samples.every(row => row.retired[0].terminal === null));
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

test('A28 preserves terminal order across repeated snapshots and PID reuse', () => {
  const data = fixture();
  for (const [births, terminals, valid] of [
    [[90, 90], ['zombie', 'zombie'], true], [[90, 90], ['zombie', 'gone'], true],
    [[90, 90], ['gone', 'gone'], true], [[90, 90], ['gone', 'zombie'], false],
    [[90, 91], ['gone', 'zombie'], true], [[90, 91], ['gone', 'gone'], true],
    [[90, 91], ['zombie', 'gone'], false], [[91, 90], ['gone', 'gone'], false],
    [[90, 90, 91], ['zombie', 'gone', 'gone'], false],
    [[90, 91, 91], ['gone', 'zombie', 'gone'], true],
  ]) {
    const obs = sample('files-sequence', { births, terminals });
    const rows = obs.detail.samples.map(s => s.retired[0]);
    assert.deepEqual(rows.map(t => t.birth), births);
    assert.deepEqual(rows.map(t => t.terminal), terminals);
    assert.equal(obs.status, valid ? 'PASS_SAMPLE' : 'NOT_PASSED', JSON.stringify({ births, terminals }));
    assert.equal(obs.denied_live, valid ? 0 : 1);
    // Recheck the sequence even when someone relabels a failed observation.
    obs.platform = JSON.parse(data.observer).platform;
    obs.status = 'PASS_SAMPLE';
    obs.denied_live = 0;
    const verify = () => checkObservation({ ...data, elapsed_ns: obs.detail.observed_ns, observer: JSON.stringify(obs) + '\n' });
    if (valid) assert.equal(verify().samples, births.length);
    else assert.throws(verify, /terminal order/);
  }
});

test('A28 never credits a live sample inside a confirmed retirement', () => {
  const data = fixture();
  for (const [births, terminals, valid] of [
    [[90, 90], ['live', 'zombie'], true],
    [[90, 90], ['zombie', 'live'], false],
    [[90, 90, 90], ['zombie', 'gone', 'live'], false],
    [[90, 90, 90], ['gone', 'live', 'gone'], false],
    [[90, 90, 90, 91], ['gone', 'live', 'gone', 'live'], false],
    [[90, 91, 91], ['gone', 'live', 'zombie'], true],
    [[90, 91], ['gone', 'live'], true],
  ]) {
    const obs = sample('files-sequence', { births, terminals });
    const rows = obs.detail.samples;
    assert.deepEqual(rows.map(row => row.pids.includes(14) ? 'live' : row.retired[0].terminal), terminals);
    assert.equal(obs.status, valid ? 'PASS_SAMPLE' : 'NOT_PASSED', JSON.stringify({ births, terminals }));
    assert.equal(obs.denied_live > 0, !valid);
    obs.status = 'PASS_SAMPLE';
    obs.denied_live = 0;
    obs.platform = JSON.parse(data.observer).platform;
    const verify = () => checkObservation({ ...data, elapsed_ns: obs.detail.observed_ns, observer: JSON.stringify(obs) + '\n' });
    if (valid) assert.equal(verify().samples, births.length);
    else assert.throws(verify, /live sample/);
  }
});

test('A28 observer and replay agree on both sides of the sampling interval boundary', () => {
  const data = fixture();
  for (const field of ['extra_ns', 'tail_ns']) {
    for (const delta of [-1, 0, 1]) {
      const obs = sample('exiting', { [field]: -225_000_000 + delta });
      assert.equal(obs.status, delta < 0 ? 'NOT_PASSED' : 'PASS_SAMPLE');
      assert.equal(obs.denied_live, 0);
      assert.equal(obs.detail.samples[1].confirmed, 1);
      obs.platform = JSON.parse(data.observer).platform;
      obs.status = 'PASS_SAMPLE';
      const check = () => checkObservation({ ...data, observer: JSON.stringify(obs) + '\n' });
      if (delta < 0) assert.throws(check);
      else assert.equal(check().samples, 2);
    }
  }
});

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
