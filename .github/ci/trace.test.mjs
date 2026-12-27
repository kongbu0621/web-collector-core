import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { complete, coverage, digest, labels, link, reviewedCoreSha256, trace } from './trace.mjs';
import { candidate, materials } from './candidate.mjs';
import { accepts, evaluate } from './report.mjs';
import { readResult } from './replay.mjs';
import { sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };

function examples() {
  const index = new Map();
  for (const row of Object.values(anchors)) {
    for (const [file, names] of Object.entries(row.tests)) {
      if (!index.has(file)) index.set(file, []);
      for (const name of names) index.get(file).push([name, 'test']);
    }
  }
  return index;
}

test('full core identity retains file, label, count, type and nesting independent of TAP ordinal', () => {
  const sample = (line, type = 'test', file = 'example', n = 2) =>
    digest(new Map([[file, labels(Array(n).fill([line, type]))]]));
  const expected = sample('ok 1 - item');
  assert.equal(sample('ok 325 - item'), expected);
  for (const other of [sample('ok 1 - item ', 'test'), sample('ok 1 - item', 'test', 'other'),
    sample('ok 1 - item', 'suite'), sample('    ok 1 - item'), sample('ok 1 - item', 'test', 'example', 1)])
    assert.notEqual(other, expected);
  assert.throws(() => trace(examples()), /per-file test names/);
});

test('G12 rejects disconnected requirements, shifted tests and missing implementation', () => {
  const index = examples();
  const { functions, acceptance } = link(index);
  assert.equal(Object.keys(functions).length, 20);
  assert.equal(Object.keys(acceptance).length, 30);
  for (const [from, to] of [['| F01 |', '| F02 |'], ['| A07 | F05,F06 |', '| A07 | F06 |'],
    ['A01、A02、A26、A28', 'A01、A02、A26'], ['../src/index.ts', '../src/no-such-file.ts']]) {
    assert.throws(() => link(index, file => readFileSync(file, 'utf8').replace(from, to)));
  }
  index.get('tests/cli.test.mjs').forEach(row => { row[0] += '-changed'; });
  assert.throws(() => link(index), /A01 missing test/);
});

test('G12 leaves unexecuted and private requirements open and propagates failed evidence', () => {
  const proof = { coreSha256: reviewedCoreSha256, ...link(examples()) };
  const checks = [...new Set(Object.values(anchors).flatMap(a => a.checks))].filter(id => !id.startsWith('A') && id !== 'archives')
    .map(id => ({ id, status: 'PASS' }));
  checks.push({ id: 'inputs', status: 'PASS' });
  const release = [{ id: 'A07 private', status: 'BLOCKED' }, { id: 'A29 long', status: 'NOT_RUN' },
    { id: 'Consumer dependencies matched reviewed archives', status: 'PASS' }];
  const result = coverage(proof, checks, release);
  assert.equal(result.acceptance.A07, 'BLOCKED');
  assert.equal(result.functions.F05, 'BLOCKED');
  assert.equal(result.acceptance.A29, 'NOT_RUN');
  assert.equal(result.functions.F17, 'NOT_RUN');
  assert.equal(result.functions.F01, 'PASS');
  assert.equal(result.acceptance.A30, 'PASS');
  release[2].status = 'BLOCKED';
  assert.equal(coverage(proof, checks, release).acceptance.A30, 'BLOCKED');
  assert.throws(() => coverage(proof, checks.slice(1), release));
  assert.throws(() => coverage(proof, checks, [release[1], ...release]));
  checks.find(c => c.id === 'browsers').status = 'FAIL';
  assert.equal(coverage(proof, checks, release).functions.F05, 'FAIL');
  checks.find(c => c.id === 'network').status = 'FAIL';
  assert.equal(coverage(proof, checks, release).acceptance.A28, 'FAIL');
  checks.find(c => c.id === 'network').status = 'NOT_RUN';
  assert.equal(coverage(proof, checks, release).acceptance.A28, 'NOT_RUN');
});

test('candidate binds required package files, source lock and reviewed browser archives', () => {
  const { name, version } = JSON.parse(readFileSync('package.json'));
  const files = materials.map(path => ({ path, size: readFileSync(path).length }));
  const pkg = { name, version, files };
  const evidence = candidate(pkg);
  assert.equal(evidence.browsers.length, 9);
  assert.equal(Object.keys(evidence.hashes).length, materials.length);
  for (const invalid of [{ name: 'other' }, { version: '0' }, { files: files.slice(1) },
    { files: [files[0], ...files] }]) assert.throws(() => candidate({ ...pkg, ...invalid }));
  for (const file of ['browsers.lock.json', 'browser-locks/win32-x64.json', 'browser-locks/linux-arm64.json',
    'docs/evidence/v01-browser-notices.json', 'package-lock.json']) {
    const data = readFileSync(file, 'utf8');
    const changed = file === 'package-lock.json' ? data.replace(/sha512-./, s => s === 'sha512-a' ? 'sha512-b' : 'sha512-a')
      : data.replace(/[0-9a-f]{64}/, s => (s[0] === '1' ? '0' : '1') + s.slice(1));
    assert.ok(changed !== data);
    assert.throws(() => candidate(pkg, path => path === file ? Buffer.from(changed) : readFileSync(path)));
  }
});

test('strict release denies green labels with absent or inconsistent proof', () => {
  const result = { ci: 'PASS', release: 'PASS', requireRelease: true };
  assert.equal(accepts(result, true), false);
  const evidence = link(examples());
  const all = names => Object.fromEntries(Object.keys(names).map(id => [id, 'PASS']));
  const matrix = { functions: all(evidence.functions), acceptance: all(evidence.acceptance) };
  assert.ok(complete(matrix));
  result.checks = evaluate({}, {}).checks.map(({ id }) => ({ id, status: 'PASS', evidence: { candidate: {} } }));
  result.releaseChecks = [{ id: 'G12 review', status: 'PASS' }, { id: 'A07 sample', status: 'BLOCKED' }];
  result.coverage = matrix;
  assert.equal(accepts(result, true), false);
  matrix.acceptance.A07 = 'BLOCKED';
  assert.equal(complete(matrix), false);
  delete matrix.acceptance.A07;
  matrix.acceptance.A31 = 'PASS';
  assert.equal(complete(matrix), false);
  result.releaseChecks[1].status = 'PASS';
  assert.equal(accepts(result, true), false);
});

test('replay binds the external digest, run, attempt, candidate, event and mode', () => {
  const expected = { head: 'a'.repeat(40), run: '17', attempt: '2', event: 'workflow_dispatch' };
  const row = { id: 'core', status: 'PASS' };
  const input = { ...expected, baseline: policy.baseline, rf4: policy.rf4, requireRelease: false,
    ci: 'PASS', checks: [row] };
  const bytes = Buffer.from(JSON.stringify(input));
  const pin = { ...expected, mode: 'ci', digest: sha(bytes) };
  assert.deepEqual(readResult(bytes, pin), input);
  for (const bad of [{ mode: 'strict' }, { mode: 'unexpected' }, { digest: '2'.repeat(64) }])
    assert.throws(() => readResult(bytes, { ...pin, ...bad }));
  for (const bad of [{ head: 'b'.repeat(40) }, { run: '18' }, { attempt: '1' }, { event: 'push' },
    { requireRelease: true }, { extra: true }, { checks: [row, row] }, { ci: 'BLOCKED' }]) {
    const altered = Buffer.from(JSON.stringify({ ...input, ...bad }));
    assert.throws(() => readResult(altered, { ...pin, digest: sha(altered) }));
  }
});
