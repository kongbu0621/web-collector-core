import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { accepts, checkConsumer, evaluate, verify } from './report.mjs';
import { checkCore, checkFiles, totals } from './evidence.mjs';
import { coreFiles, partition, runFiles, sha, shards } from './core.mjs';
import policy from './pr21.json' with { type: 'json' };

const success = () => Object.fromEntries(
  evaluate({}, {}).checks.map(({ id }) => [id, { outcome: 'success' }])
);
const validators = Object.fromEntries(Object.keys(verify('unused')).map(key => [key, () => {}]));

test('missing validators and dropped evidence never turn into a green CI', () => {
  const result = evaluate(success(), {});
  assert.equal(result.ci, 'FAIL');
  for (const name of Object.keys(validators)) {
    const partial = { ...validators };
    delete partial[name];
    const result = evaluate(success(), partial);
    assert.equal(result.checks.find(c => c.id === name).status, 'FAIL');
  }
});

test('CI success never grants release without external validation', () => {
  const result = evaluate(success(), validators);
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
  const incomplete = evaluate(steps, validators);
  const state = id => incomplete.checks.find(c => c.id === id).status;
  assert.equal(state('node'), 'NOT_RUN');
  assert.equal(state('schemas'), 'NOT_RUN');
  assert.equal(state('core'), 'BLOCKED');
  assert.equal(incomplete.ci, 'BLOCKED');
  assert.ok(!accepts(incomplete, false));
  steps.consumer.outcome = 'failure';
  assert.equal(evaluate(steps, validators).ci, 'FAIL');
});
test('successful commands with invalid evidence cannot pass', () => {
  const result = evaluate(success(), { ...validators, architecture() { throw new Error('missing RF4'); } });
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
    tap.replace('ok 1 - sample', 'ok 1 - sample # SKIP'), tap.replace('sample', 'sample # TODO'),
    tap.replace('# tests 2', '# tests bogus\n# tests 2'), tap.replace('# suites 0', '# suites 2'),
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
  const hashes = runFiles([file], dir);
  const tap = readFileSync(join(dir, 'results.tap'), 'utf8');
  const cases = readFileSync(join(dir, 'cases.ndjson'), 'utf8');
  const files = [relative(process.cwd(), file).split(sep).join('/')];
  assert.deepEqual(hashes, { tap: sha(tap), cases: sha(cases) });
  const counts = totals(tap);
  assert.equal(counts.tests, 2);
  checkFiles(files, cases, counts);
  assert.throws(() => totals(tap.replace('    ok 1', '    ok 9')));
  assert.throws(() => totals(tap.replace('    1..1', '    1..2')));
  assert.throws(() => checkFiles(files, cases + cases, counts));
  writeFileSync(file, '');
  runFiles([file], dir);
  const empty = readFileSync(join(dir, 'results.tap'), 'utf8');
  assert.equal(totals(empty).tests, 1); // Node emits a synthetic success for an empty file.
  assert.throws(() => checkFiles(files, readFileSync(join(dir, 'cases.ndjson'), 'utf8'), totals(empty)));
});

function sampleShard(files, index, tests) {
  const tap = fixtureTap(tests);
  const cases = files.map((file, i) => {
    const count = i === 0 ? tests - files.length + 1 : 1;
    return JSON.stringify({ file, success: true, counts: { tests: count, passed: count, failed: 0,
      suites: 0, topLevel: count, cancelled: 0, skipped: 0, todo: 0 } });
  }).join('\n');
  return { manifest: { index, files, head: 'candidate', node: process.version, run: '42',
    attempt: '1', build: sha('build'), hashes: { tap: sha(tap), cases: sha(cases) } }, tap, cases };
}
test('every root test file runs once and all shards must match this run and commit', () => {
  const files = coreFiles();
  assert.ok(files.length >= policy.testFiles);
  const per = Math.floor(policy.tests / shards);
  const items = Array.from({ length: shards }, (_, i) =>
    sampleShard(partition(files, i + 1), i + 1, per + (i < policy.tests % shards ? 1 : 0)));
  assert.deepEqual(items.flatMap(item => item.manifest.files).sort(), files);
  const verifyParts = () => checkCore(files, i => items[i - 1], 'candidate', '42', '2', sha('build'));
  assert.equal(verifyParts().pass, 10065);
  const first = items[0];
  for (const wrong of [{ attempt: undefined }, { attempt: '0' }, { attempt: '3' },
    { build: sha('different build') }, { run: '41' }, { head: 'old' }, { index: 2 }, { node: 'v22' },
    { files: first.manifest.files.slice(1) }, { files: items[1].manifest.files }]) {
    items[0] = { ...first, manifest: { ...first.manifest, ...wrong } };
    assert.throws(verifyParts);
  }
  items[0] = { ...first, tap: items.at(-1).tap };
  assert.throws(verifyParts, /TAP digest/);
  items[0] = { ...first, cases: items.at(-1).cases };
  assert.throws(verifyParts, /Case digest/);
  items[0] = sampleShard(first.manifest.files, 1, per - 1);
  assert.throws(verifyParts, /Below PR 21/);
  items[0] = first;
  items.pop();
  assert.throws(verifyParts);
});
test('RF4 checks cannot be replaced by unrelated checks or another revision', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-arch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = data => writeFileSync(join(dir, 'architecture.json'), JSON.stringify(data));
  const { architecture } = verify(dir);
  const valid = { status: 'PASS', baseline: policy.rf4, schemas: 11, modules: 61, declarations: 61, checks: policy.architecture };
  save(valid);
  assert.equal(architecture().checks, 11);
  save({ ...valid, baseline: policy.baseline });
  assert.throws(architecture);
  save({ ...valid, checks: ['other', ...valid.checks.slice(1)] });
  assert.throws(architecture, /Missing check/);
});
test('an incomplete CI test log cannot pass the reporting gate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rules } = verify(dir);
  const save = tap => writeFileSync(join(dir, 'report-tests.tap'), tap);
  for (const tap of ['', fixtureTap(10), fixtureTap(11).replace('ok 1 - sample', 'ok 1 - sample # TODO')]) {
    save(tap);
    assert.throws(rules);
  }
  save(fixtureTap(11));
  assert.equal(rules().pass, 11);
});
test('A21 and RF4 require evidence of unchanged files and denied operations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { readonly, compatibility } = verify(dir);
  const save = (name, data) => writeFileSync(join(dir, name + '.json'), JSON.stringify(data));
  const a21 = { test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
    events: 0, network: 0, existing_file_unchanged: true, journal_unchanged: true,
    initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
    sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
    restored: { status: 'success', network: 1 } };
  save('readonly', a21);
  readonly();
  for (const change of [{ writable: true }, { status: 'success' }, { network: 1 },
    { journal_unchanged: false }, { initialized: { writable: false, denied: [] } }, { restored: null }]) {
    save('readonly', { ...a21, ...change });
    assert.throws(readonly);
  }
  save('baseline', { version: '0.1.0-current' });
  const hashes = { 'run.sqlite': sha('db'), 'events.jsonl': sha('events'), 'records.jsonl': sha('records') };
  const valid = { status: 'PASS', checks: policy.compatibility, previous_commit: policy.rf4,
    previous_runtime: 'rf3', current_runtime: 'current', journal_format: 4,
    terminal_content_sha256: hashes, paused_content_sha256: hashes };
  save('compatibility', valid);
  assert.equal(compatibility().checks, 10);
  for (const change of [{ previous_runtime: 'unknown' }, { terminal_content_sha256: null },
    { paused_content_sha256: { ...hashes, 'run.sqlite': '' } }, { checks: valid.checks.slice(1) }]) {
    save('compatibility', { ...valid, ...change });
    assert.throws(compatibility);
  }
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
