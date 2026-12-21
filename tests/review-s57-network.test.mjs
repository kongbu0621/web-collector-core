import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';

function audit(name, optimized = false, control = {}) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const args = ['-B', ...(optimized ? ['-O'] : []), 'tests/diagnostics/network-audit.py', name, JSON.stringify(control)];
  const result = spawnSync(python, args, {encoding: 'utf8', timeout: 15000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const name of ['normal', 'external', 'nonzero']) {
  for (const control of [{encoding: 'utf-8-sig'}, {encoding: 'utf-16'}, {newline: '\r\n'}, {size: 1}, {size: 31}]) {
    test('A28 report bytes / ' + name + ' / ' + JSON.stringify(control), () => {
      const {status, report, canonical, flushed} = audit(name, false, control);
      assert.equal(status, name === 'normal' ? 0 : 1);
      assert.ok(canonical && flushed);
      assert.equal(report.status, name === 'normal' ? 'PASS_SAMPLE' : 'NOT_PASSED');
      assert.equal(report.external_observations, name === 'external' ? 2 : 0);
      assert.equal(report.code, name === 'nonzero' ? 7 : 0);
    });
  }
}

for (const control of [{size: null}, {size: 0}, {size: -1}, {size: true}, {size: 'oversize'}, {flush_error: true}]) {
  test('A28 report bytes / write failure / ' + JSON.stringify(control), () => {
    const {status, actions, report} = audit('normal', false, control);
    assert.equal(status, 'OSError');
    assert.deepEqual(actions, ['spawn']);
    // A flush can fail even after the entire record has reached the buffer.
    if (control.flush_error) assert.equal(report.status, 'PASS_SAMPLE');
    else assert.equal(report, null);
  });
}

for (const arg of ['--smoke', '--long', '--help', 'report.json']) {
  test('A28 arguments / ' + arg, () => {
    const {status, actions, report} = audit('normal', false, {args: [arg]});
    assert.equal(status, 'usage');
    assert.deepEqual(actions, []);
    assert.equal(report, null);
  });
}

for (const name of ['missing', 'unreadable', 'deep', 'package-lock.json', 'browsers.lock.json']) {
  test('A28 unreadable workload or lock / ' + name, () => {
    const {status, report, canonical, flushed} = audit(name, false, {deep_lock: name});
    assert.equal(status, 1);
    assert.ok(canonical && flushed);
    assert.equal(report.status, 'NOT_PASSED');
    assert.equal(report.code, 0);
    assert.deepEqual(report.pages, {});
    assert.equal(report.loopback_observations, 10);
  });
}

// Three stable PIDs, one changing during the socket read and optionally a
// fourth stable PID. Test the process and loopback requirements separately.
for (const transition of ['stable', 'zombie', 'gone', 'reused', 'denied', 'stale']) {
  for (const scenario of ['fourth', 'spare', 'only loopback', 'external']) {
    test('A28 socket snapshot / ' + transition + ' / ' + scenario, () => {
      const stable = transition === 'stable', denied = transition === 'denied';
      const extra = scenario !== 'fourth', only = scenario === 'only loopback';
      const external = scenario === 'external' && transition !== 'stale';
      const addresses = ['127.0.0.1', '::ffff:127.0.0.1'];
      if (external) addresses.push('192.0.2.1');
      const {status, report} = audit('snapshot', false, {transition, extra, only, addresses});
      const pass = (stable || (extra && !only)) && !denied && !external;
      assert.equal(status, pass ? 0 : 1);
      assert.equal(report.status, pass ? 'PASS_SAMPLE' : 'NOT_PASSED');
      assert.equal(report.process_count, 3 + Number(extra) + Number(stable));
      assert.equal(report.loopback_observations, (only ? 0 : extra ? 8 : 6) + (stable ? 4 : 0));
      assert.equal(report.external_observations, external ? 2 : 0);
      assert.equal(report.denied_live, denied ? 2 : 0);
      assert.equal(report.exited_observations, stable || denied ? 0 : 2);
    });
  }
}

for (const name of ['normal', 'ipv6', 'mapped', 'crlf', 'legacy', 'gone', 'zombie', 'became-zombie']) {
  test('A28 complete local smoke / ' + name, () => {
    const {status, actions, report} = audit(name);
    assert.equal(status, 0);
    assert.deepEqual(actions, ['spawn']);
    assert.equal(report.status, 'PASS_SAMPLE');
    assert.equal(report.sample_count, 2);
    const exited = ['gone', 'zombie', 'became-zombie'].includes(name);
    assert.equal(report.process_count, exited ? 4 : 5);
    assert.equal(report.exited_observations, exited ? 2 : 0);
    assert.equal(report.loopback_observations, exited ? 8 : 10);
    assert.equal(report.denied_live, 0);
    assert.equal(report.external_observations, 0);
    assert.deepEqual(report.pages, {http: 4, browser: 4, stealth: 4});
    assert.equal(report.vendor_credentials_injected, false);
  });
}

for (const name of ['empty', 'counts-only', 'no-start', 'no-end', 'extra-round', 'failure', 'incomplete',
  'limits', 'not-smoke', 'wrong-pages', 'wrong-round', 'wrong-counts', 'regressed-clock', 'peak',
  'unexpected-field', 'duplicate', 'rounded', 'nonfinite', 'truncated', 'blank', 'separators', 'encoding']) {
  test('A28 incomplete workload / ' + name, () => {
    const {status, actions, report} = audit(name);
    assert.equal(status, 1);
    assert.deepEqual(actions, ['spawn']);
    assert.equal(report.status, 'NOT_PASSED');
    assert.equal(report.code, 0);
    assert.deepEqual(report.pages, {});
    assert.equal(report.loopback_observations, 10);
  });
}

for (const name of ['nonzero', 'too-few', 'no-loopback', 'external', 'denied', 'status-denied', 'tree-denied']) {
  test('A28 inconclusive or failed observation / ' + name, () => {
    const {status, report} = audit(name);
    assert.equal(status, 1);
    assert.equal(report.status, 'NOT_PASSED');
    assert.equal(report.code, name === 'nonzero' ? 7 : 0);
    assert.equal(report.denied_live, name.endsWith('denied') ? 2 : 0);
    assert.equal(report.external_observations, name === 'external' ? 2 : 0);
    if (name === 'no-loopback') assert.equal(report.loopback_observations, 0);
    if (name === 'too-few') assert.equal(report.process_count, 3);
  });
}

for (const name of ['init-error', 'interrupt', 'timeout']) {
  test('A28 observer joins child / ' + name, () => {
    const {status, actions, report} = audit(name);
    assert.equal(status, name === 'init-error' ? 'OSError' : 'KeyboardInterrupt');
    assert.deepEqual(actions, ['spawn', 'terminate', 'wait', ...(name === 'timeout' ? ['kill', 'wait'] : [])]);
    assert.equal(report, null);
  });
}

for (const name of ['no-manifest', 'empty-manifest']) {
  test('A28 requires manifest even under Python optimization / ' + name, () => {
    for (const optimized of [false, true]) {
      const {status, actions, report} = audit(name, optimized);
      assert.equal(status, 'usage');
      assert.deepEqual(actions, []);
      assert.equal(report, null);
    }
  });
}
