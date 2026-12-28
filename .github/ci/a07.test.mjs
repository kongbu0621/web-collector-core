import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReviewKey } from '../../scripts/practice-key.mjs';
import { checkedOutcome, evaluate, renderSummary } from './report.mjs';
import { link, reviewedCoreSha256 } from './trace.mjs';
import anchors from './acceptance.json' with { type: 'json' };
import policy from './pr21.json' with { type: 'json' };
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
    started_at: time(30000 + i * 5000), finished_at: time(31500 + i * 5000), duration_ms: 1400,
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

// Exercise the real workflow path without a signing option in production.
// Only this test process sees the ephemeral public key. Nothing is written.
function workflow(t) {
  const read = fs.readFileSync;
  const path = new URL('./a07-public.pem', import.meta.url).href;
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) =>
    file?.href === path ? pem : read(file, ...args));
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const token = signed(card());
  const index = new Map();
  for (const { tests } of Object.values(anchors))
    for (const [file, names] of Object.entries(tests))
      index.set(file, [...(index.get(file) ?? []), ...names.map(name => [name, 'test'])]);
  const { head, tree, checkedAt, build, tests: testsSha256, integrity, dependencies } = expected;
  const sha256 = digest('package');
  const baseline = { head, tree, checkedAt, testsSha256,
    sha256: { 'package-lock.json': dependencies, 'browsers.lock.json': inputs.http } };
  const data = {
    baseline: { ...baseline, reportSha256: digest(JSON.stringify(baseline, null, 2) + '\n') },
    core: { trace: { coreSha256: reviewedCoreSha256, ...link(index) }, build, testsSha256 },
    consumer: { integrity, candidate: { lock: dependencies }, sha256 },
    browsers: { build, testsSha256, lock: inputs.http, consumer: { sha256 },
      probes: { chromium: {}, camoufox: {} } },
  };
  const steps = Object.fromEntries([...Object.keys(data), 'inputs'].map(id => [id, { outcome: 'success' }]));
  const validators = Object.fromEntries(Object.entries(data).map(([id, evidence]) =>
    [id, () => ({ reportSha256: digest(id), ...evidence })]));
  return (changes, input = token) => {
    const outcomes = Object.fromEntries(Object.entries(changes).map(([id, outcome]) => [id, { outcome }]));
    return { head, run: '1', attempt: '1', baseline: policy.baseline, rf4: policy.rf4,
      event: 'workflow_dispatch', requireRelease: false, ...evaluate({ ...steps, ...outcomes }, validators, false, input) };
  };
}

test('A07 never announces a verified sample when browser or final checkout evidence is missing', t => {
  const run = workflow(t);
  const gate = r => r.releaseChecks.find(c => c.id.startsWith('A07 '));
  for (const browsers of ['success', 'skipped', 'cancelled', 'failure']) {
    for (const inputs of ['success', 'skipped', 'cancelled', 'failure']) {
      const pair = [browsers, inputs];
      const expected = pair.includes('failure') ? 'FAIL' : pair.every(s => s === 'success') ? 'PASS' : 'BLOCKED';
      for (const token of [undefined, '', 'untrusted fixture']) {
        const r = run({ browsers, inputs }, token);
        const status = token === 'untrusted fixture' ? 'FAIL' : token === '' && expected === 'PASS' ? 'BLOCKED' : expected;
        assert.equal(gate(r).status, status);
        assert.equal(r.coverage.acceptance.A07, status);
        assert.equal(renderSummary(r).includes('A07 verified'), status === 'PASS');
        assert.doesNotMatch(JSON.stringify(r), /untrusted fixture/);
        if (token === undefined) assert.equal(gate(r).reportSha256, digest('private report'));
      }
    }
  }
});

test('A07 rejects a different workflow commit even when another job failed', t => {
  const result = workflow(t)({ windows: 'failure' });
  assert.match(renderSummary(result), /A07 verified/);
  assert.throws(() => checkedOutcome({ ...result, head: 'f'.repeat(40) }, false, false), /A07.*commit/);
});

test('A07 fails closed on contradictory candidate metadata in a partial report', t => {
  const run = workflow(t);
  for (const change of [
    e => delete e.core.trace,
    e => delete e.core.trace.coreSha256,
    e => e.core.trace.coreSha256 = digest('other case names'),
    e => e.baseline.checkedAt = time(18000001),
    e => e.baseline.reportSha256 = digest('different time'),
    e => e.baseline.testsSha256 = digest('other tests'),
    e => e.consumer.candidate.lock = digest('other lock'),
    e => e.browsers.build = digest('other build'),
    e => e.browsers.testsSha256 = digest('other tests'),
    e => e.browsers.lock = digest('other browsers'),
    e => e.browsers.consumer.sha256 = digest('other package'),
  ]) {
    const result = structuredClone(run({ windows: 'failure' }));
    change(Object.fromEntries(result.checks.map(c => [c.id, c.evidence])));
    const row = practiceCheck(result.checks, result.releaseChecks.find(c => c.id.startsWith('A07 ')).receipt);
    assert.equal(row.status, 'FAIL', String(change));
    assert.equal(row.receipt, 'invalid');
    assert.ok(!('reportSha256' in row));
  }
});

test('A07 reads only the original private Linux key at the documented path and mode', t => {
  if (process.platform !== 'linux') {
    assert.throws(() => readReviewKey('unused'));
    return;
  }
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'private'), path = join(dir, 'key'), alias = join(root, 'alias');
  fs.mkdirSync(dir);
  const write = (file, key) => fs.writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }),
    { flag: 'wx', mode: 0o600 });
  write(path, privateKey);
  assert.ok(readReviewKey(path).equals(privateKey));
  for (const mode of [0o400, 0o700, 0o4600, 0o640, 0o601]) {
    fs.chmodSync(path, mode);
    assert.throws(() => readReviewKey(path));
  }
  fs.chmodSync(path, 0o600);
  fs.symlinkSync(dir, alias);
  fs.symlinkSync(path, join(root, 'link'));
  assert.throws(() => readReviewKey(join(alias, 'key')));
  assert.throws(() => readReviewKey(join(root, 'link')));
  fs.linkSync(path, join(root, 'hard'));
  assert.throws(() => readReviewKey(path));
  fs.unlinkSync(join(root, 'hard'));
  const other = join(dir, 'other');
  write(other, generateKeyPairSync('ed448').privateKey);
  assert.throws(() => readReviewKey(other));
  assert.ok(readReviewKey(path).equals(privateKey));

  const replacement = join(dir, 'replacement');
  write(replacement, privateKey);
  const read = fs.readSync;
  const mock = t.mock.method(fs, 'readSync', (...args) => {
    const length = read(...args);
    fs.renameSync(replacement, path);
    return length;
  }, { times: 1 });
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  assert.throws(() => readReviewKey(path));
  assert.equal(mock.mock.callCount(), 1);
  assert.ok(mock.mock.calls[0].arguments[1].every(byte => byte === 0));
});
