import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';

function audit(name, optimized = false) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const args = ['-B', ...(optimized ? ['-O'] : []), 'tests/diagnostics/network-audit.py', name];
  const result = spawnSync(python, args, {encoding: 'utf8', timeout: 15000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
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
