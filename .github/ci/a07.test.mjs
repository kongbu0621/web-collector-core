import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { evaluate } from './report.mjs';
import { modes, plan, targets } from '../../scripts/practice-source.mjs';
import { publicReceipt, verifyReceipt, practiceCheck } from './a07.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const time = n => new Date(1700000000000 + n).toISOString();
const lock = readFileSync('browser-locks/linux-arm64.json');
const versions = JSON.parse(lock).builds;
const inputs = { head: '1'.repeat(40), tree: '2'.repeat(40), platform: 'linux-arm64',
  build: digest('build'), tests: digest('tests'), dependencies: digest('dependencies'),
  http: digest(readFileSync('browsers.lock.json')), browser: digest(lock),
  package: { integrity: 'sha512-' + createHash('sha512').update('tgz').digest('base64') } };
const expected = { head: inputs.head, tree: inputs.tree, build: inputs.build, tests: inputs.tests,
  dependencies: inputs.dependencies, integrity: inputs.package.integrity, checkedAt: time(18000000) };

function example() {
  const samples = plan.map(({ kind, mode, repeat }, i) => ({
    kind, mode, repeat, backend: modes[mode], valid_content: true, partial: false, http: 200, code: null,
    version: mode === 'http' ? null : versions[mode === 'browser' ? 'chromium-headless' : 'camoufox'].version,
    started_at: time(30000 + i * 7000), finished_at: time(33500 + i * 7000), duration_ms: 3400,
    records: targets[kind].count, contentSha256: targets[kind].digest, eventsSha256: digest('events-' + i),
    run_id: 'private fixture', config: 'private fixture',
  }));
  const entries = Array.from({length: 8}, () => ({ url: 'private fixture' }));
  entries[7] = { key: 'negative', status: 400, sha256: '5d8ed51245f08ae41f7be02dfbf5f35e975d2bdc5e94494dabb568cd86131be8' };
  return { inputs, samples, permission: { interval: 3000, started: time(0), checked: time(25500), entries },
    acceptance: 'PASS', a07: 'PASS' };
}

function signed(card, encode = JSON.stringify) {
  const body = Buffer.from(encode(card));
  return body.toString('base64url') + '.' + sign(null, body, privateKey).toString('base64url');
}
const card = () => publicReceipt(example(), digest('private report'));
const check = token => verifyReceipt(token, expected, publicKey);

test('A07 receipt projects only approved fields and validates the ordered public exercise', () => {
  const proof = card(), token = signed(proof);
  assert.doesNotMatch(JSON.stringify(proof), /private fixture|run_id|config|url|cookie|manifest/i);
  assert.deepEqual(check(token), proof);
  for (const change of [p => p.a07 = 'FAIL', p => p.acceptance = 'BLOCKED',
    p => p.samples[5].valid_content = false, p => p.samples[4].partial = true,
    p => p.samples[0].code = 'BLOCKED', p => p.permission.entries.pop()]) {
    const copy = example();
    change(copy);
    assert.throws(() => publicReceipt(copy, digest('private report')));
  }
});

test('A07 binds the public preflight duration to the final interval and the full exercise window', () => {
  for (const interval of [3000, 3001, 4500, 10000]) {
    const proof = card(), minimum = 4 * 3000 + 3 * interval;
    proof.interval = interval;
    proof.checked = time(minimum);
    for (const [i, sample] of proof.samples.entries()) {
      const start = minimum + interval + i * 2 * interval;
      sample.started_at = time(start);
      sample.finished_at = time(start + interval);
      sample.duration_ms = interval;
    }
    assert.deepEqual(check(signed(proof)), proof);
    proof.checked = time(minimum - 1);
    assert.throws(() => check(signed(proof)));
  }
  const proof = card(), last = proof.samples.at(-1);
  last.started_at = time(1796500);
  last.finished_at = time(1800000);
  assert.deepEqual(check(signed(proof)), proof);
  last.started_at = last.finished_at;
  last.duration_ms = 0;
  assert.throws(() => check(signed(proof)));
});

test('A07 rejects altered signatures, unknown authorities, noncanonical fields and extra data', () => {
  const proof = card(), token = signed(proof);
  assert.deepEqual(check(token), proof);
  const [data, signature] = token.split('.');
  for (const input of [true, '', 'PASS', token + '=', token + '.x', 'x'.repeat(16000), data,
    data + '.' + (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1),
    signed(proof, value => JSON.stringify(value, null, 2)),
    signed(proof, value => '{"schema":"duplicate",' + JSON.stringify(value).slice(1)),
    signed({ ...proof, cookie: 'sensitive' })]) assert.throws(() => check(input));
  assert.throws(() => verifyReceipt(token, expected, generateKeyPairSync('ed25519').publicKey));
  assert.throws(() => verifyReceipt(token, expected));
});

test('A07 pins the exact checkout, package, inputs and age at candidate assessment', () => {
  const token = signed(card());
  check(token);
  for (const name of ['head', 'tree', 'build', 'tests', 'dependencies', 'integrity'])
    assert.throws(() => verifyReceipt(token, { ...expected, [name]: '0'.repeat(expected[name].length) }, publicKey));
  for (const checkedAt of [time(70000), time(86400001), 'invalid', undefined])
    assert.throws(() => verifyReceipt(token, { ...expected, checkedAt }, publicKey));
  verifyReceipt(token, { ...expected, checkedAt: time(86400000) }, publicKey);
});

test('A07 independently rejects re-signed incomplete, stale and contradictory controls', () => {
  check(signed(card()));
  for (const change of [
    p => p.schema = 'other', p => p.report = 'invalid', p => p.platform = 'unknown',
    p => p.browser = digest('other'), p => p.http = digest('other'), p => p.interval = 2999,
    p => p.negative.status = 200, p => p.negative.sha256 = digest('negative'),
    p => p.samples.pop(), p => p.samples.reverse(), p => p.samples[4] = p.samples[3],
    p => p.samples[3].http = 403, p => p.samples[3].backend = 'impit',
    p => p.samples[2].records = 9, p => p.samples[1].version = 'unlocked',
    p => p.samples[1].started_at = p.samples[0].finished_at,
    p => p.samples[5].duration_ms = -1, p => p.samples[6].finished_at = time(1800001),
    p => p.samples[8].eventsSha256 = p.samples[3].eventsSha256,
    p => p.samples[5].contentSha256 = digest('wrong content'), p => p.samples[0].extra = 'private',
  ]) {
    const proof = card();
    change(proof);
    assert.throws(() => check(signed(proof)), String(change));
  }
});

test('A07 requires the robots gap in both public clocks for every successful sample', () => {
  for (const interval of [3000, 3001, 10000]) {
    const proof = card();
    proof.interval = interval;
    proof.checked = time(50000);
    for (const [i, row] of proof.samples.entries()) {
      const start = 60000 + i * 21000;
      row.started_at = time(start);
      row.finished_at = time(start + interval);
      row.duration_ms = interval;
    }
    assert.deepEqual(check(signed(proof)), proof);
    for (const row of proof.samples) {
      row.duration_ms = interval - 1;
      assert.throws(() => check(signed(proof)));
      row.duration_ms = interval + 1;
      assert.deepEqual(check(signed(proof)), proof);
      row.duration_ms = interval;
      const end = row.finished_at;
      row.finished_at = new Date(Date.parse(end) - 1).toISOString();
      assert.throws(() => check(signed(proof)));
      row.finished_at = end;
    }
  }
});

test('A07 enforces the single-run budget even inside the total receipt window', () => {
  const proof = card(), last = proof.samples.at(-1);
  last.finished_at = time(200000);
  last.duration_ms = 110000;
  assert.deepEqual(check(signed(proof)), proof);
  last.duration_ms++;
  assert.throws(() => check(signed(proof)));
});

test('A07 never accepts a flag, leaks unverified input or supplies a release pass on missing proof', () => {
  const absent = practiceCheck([], '');
  assert.equal(absent.status, 'BLOCKED');
  for (const token of ['true', 'PASS', 'private fixture', signed(card())]) {
    const rejected = practiceCheck([], token);
    assert.equal(rejected.status, 'FAIL');
    assert.ok(!JSON.stringify(rejected).includes(token));
    const result = evaluate({}, {}, true, token);
    assert.equal(result.release, 'FAIL');
    assert.equal(result.releaseChecks.find(r => r.id.startsWith('A07 ')).status, 'FAIL');
  }
});
