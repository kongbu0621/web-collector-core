import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accepts, checkConsumer, checkCore, evaluate, totals, verify } from './report.mjs';
import { coreFiles, partition, shards } from './core.mjs';
import policy from './pr21.json' with { type: 'json' };

const success = () => Object.fromEntries(
  evaluate({}, {}).checks.map(({ id }) => [id, { outcome: 'success' }])
);
test('CI success never grants release without external validation', () => {
  const result = evaluate(success(), {});
  assert.equal(result.ci, 'PASS');
  assert.equal(result.release, 'BLOCKED');
  assert.ok(accepts(result, false));
  assert.ok(!accepts(result, true));
  assert.equal(result.releaseChecks.find(c => c.id.startsWith('A07')).status, 'BLOCKED');
});
test('failure takes priority over cancellation, skipped and missing steps', () => {
  const steps = success();
  delete steps.node;
  steps.schemas.outcome = 'skipped';
  steps.core.outcome = 'cancelled';
  const incomplete = evaluate(steps, {});
  const state = id => incomplete.checks.find(c => c.id === id).status;
  assert.equal(state('node'), 'NOT_RUN');
  assert.equal(state('schemas'), 'NOT_RUN');
  assert.equal(state('core'), 'BLOCKED');
  assert.equal(incomplete.ci, 'BLOCKED');
  assert.ok(!accepts(incomplete, false));
  steps.consumer.outcome = 'failure';
  assert.equal(evaluate(steps, {}).ci, 'FAIL');
});
test('successful commands with invalid evidence cannot pass', () => {
  const result = evaluate(success(), { architecture() { throw new Error('missing RF4'); } });
  assert.equal(result.ci, 'FAIL');
  assert.equal(result.release, 'FAIL');
  assert.equal(result.checks.find(c => c.id === 'architecture').reason, 'missing RF4');
});
function fixtureTap(n) {
  return ['TAP version 13', ...Array.from({ length: n }, (_, i) => 'ok ' + (i + 1) + ' - sample'),
    '1..' + n, '# tests ' + n, '# suites 0', '# pass ' + n, '# fail 0', '# cancelled 0',
    '# skipped 0', '# todo 0', '# duration_ms 1.5', ''].join('\n');
}
test('truncated, skipped, duplicated and contradictory TAP cannot pass', () => {
  const tap = fixtureTap(2);
  assert.equal(totals(tap.replaceAll('\n', '\r\n')).pass, 2);
  for (const broken of ['', tap.slice(0, -12), tap + tap, tap.replace('ok 1', 'not ok 1'),
    tap.replace('1..2', '1..1'), tap.replace('ok 2', 'ok 1'), tap.replace('pass 2', 'pass 1'),
    ...['todo','cancelled','fail','skipped'].map(k => tap.replace(k + ' 0', k + ' 1'))]) {
    assert.throws(() => totals(broken));
  }
});
test('real Node TAP with nested cases is accepted', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-tap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.mjs');
  writeFileSync(file, "import { test } from 'node:test';test('parent', t => t.test('child', () => {}));");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const tap = execFileSync(process.execPath, ['--test', '--test-reporter=tap', file], { env, encoding: 'utf8' });
  assert.equal(totals(tap).pass, 2);
});
test('every root test file runs once and all shards must match this run and commit', () => {
  const files = coreFiles();
  assert.ok(files.length >= policy.testFiles);
  const per = Math.floor(policy.tests / shards);
  const items = Array.from({ length: shards }, (_, i) => ({
    manifest: { index: i + 1, files: partition(files, i + 1), head: 'candidate', node: process.version, run: '42' },
    tap: fixtureTap(per + (i < policy.tests % shards ? 1 : 0)),
  }));
  assert.deepEqual(items.flatMap(item => item.manifest.files).sort(), files);
  const verifyParts = () => checkCore(files, i => items[i - 1], 'candidate', '42');
  assert.equal(verifyParts().pass, 10065);
  const first = items[0];
  for (const wrong of [{ run: '41' }, { head: 'old' }, { index: 2 }, { node: 'v22' },
    { files: first.manifest.files.slice(1) }, { files: items[1].manifest.files }]) {
    items[0] = { ...first, manifest: { ...first.manifest, ...wrong } };
    assert.throws(verifyParts);
  }
  items[0] = { ...first, tap: fixtureTap(per - 1) };
  assert.throws(verifyParts, /Below PR 21/);
  items.pop();
  assert.throws(verifyParts);
});
test('RF4 checks cannot be replaced by unrelated checks or another revision', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-arch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = data => writeFileSync(join(dir, 'architecture.json'), JSON.stringify(data));
  const { architecture } = verify(dir);
  const valid = { status: 'PASS', baseline: policy.rf4, schemas: 11, checks: policy.architecture };
  save(valid);
  assert.equal(architecture().checks, 11);
  save({ ...valid, baseline: policy.baseline });
  assert.throws(architecture);
  save({ ...valid, checks: ['other', ...valid.checks.slice(1)] });
  assert.throws(architecture, /Missing check/);
});
test('archive must match bytes and cross-language checks from fresh consumer', () => {
  const bytes = Buffer.from('verified build');
  const checks = [...policy.consumer];
  const report = { status: 'PASS', package: 'verified.tgz', checks,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.equal(checkConsumer(report, report.package, bytes).checks, 37);
  assert.throws(() => checkConsumer(report, report.package, Buffer.from('other build')));
  assert.throws(() => checkConsumer(report, 'other.tgz', bytes));
  checks.splice(checks.indexOf('relocated-batch-python'), 1, 'unrelated');
  assert.throws(() => checkConsumer(report, report.package, bytes));
});
