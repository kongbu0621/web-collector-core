import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto, { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { versions as installedVersions } from '../../dist/index.js';
import { readReviewKey, signReceipt } from '../../scripts/practice-key.mjs';
import { PracticeFiles } from '../../scripts/practice-files.mjs';
import { prepareLive, prepareOutput } from '../../scripts/practice-output.mjs';
import { checkPracticeRuntime, checkPracticeVersions, permission } from '../../scripts/practice-permission.mjs';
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
  const integrity = 'sha512-' + 'A'.repeat(85) + 'B==';
  assert.deepEqual(Buffer.from(integrity.slice(7), 'base64'), Buffer.alloc(64));
  assert.throws(() => verifyReceipt(signed({ ...card(), integrity }), { ...expected, integrity }, publicKey));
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

// Exercise the real workflow path without a signing option in production.
// Only this test process sees the ephemeral public key. Nothing is written.
function mockAuthority(t) {
  const read = fs.readFileSync;
  const path = new URL('./a07-public.pem', import.meta.url).href;
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) =>
    file?.href === path ? pem : read(file, ...args));
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
}

function workflow(t) {
  mockAuthority(t);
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

test('A07 validates the projection before reading a key and matches the reviewer before signing', t => {
  if (process.platform !== 'linux') return;
  mockAuthority(t);
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'key'), wrong = join(dir, 'other');
  const write = (file, key) => fs.writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  write(wrong, generateKeyPairSync('ed25519').privateKey);
  write(path, privateKey);
  const open = t.mock.method(fs, 'openSync');
  const signing = t.mock.method(crypto, 'sign');
  syncBuiltinESMExports();
  t.after(() => { open.mock.restore(); signing.mock.restore(); syncBuiltinESMExports(); });
  const reads = () => open.mock.calls.filter(call => [wrong, path].includes(call.arguments[0])).length;
  const recheck = t.mock.fn();
  const issue = (result = example()) => signReceipt(result, digest('private report'), path, recheck);
  const clock = ms => t.mock.timers.setTime(Date.parse(time(ms)));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time(0)) });
  for (const ms of [0, 86400001]) {
    clock(ms);
    assert.throws(() => issue());
  }
  clock(86400000);
  for (const change of [r => r.samples[4].records++, r => r.samples[0].duration_ms = 0,
    r => r.permission.entries.at(-1).status = 200, r => r.samples[1].eventsSha256 = r.samples[0].eventsSha256]) {
    const result = example();
    change(result);
    assert.throws(() => issue(result));
  }
  assert.equal(reads(), 0);
  assert.throws(() => signReceipt(example(), digest('private report'), wrong, recheck));
  assert.equal(reads(), 1);
  assert.equal(signing.mock.callCount(), 0);
  assert.deepEqual(check(issue()), card());
  assert.equal(reads(), 2);
  assert.equal(signing.mock.callCount(), 1);
  signing.mock.mockImplementationOnce(() => Buffer.alloc(64));
  assert.throws(() => issue());
  signing.mock.mockImplementationOnce(() => {
    clock(86400001);
    return signing.mock.calls[0].result;
  });
  assert.throws(() => issue());
  assert.equal(signing.mock.callCount(), 3);
});

test('A07 rechecks the candidate before key access and after signing before the final clock check', t => {
  if (process.platform !== 'linux') return;
  mockAuthority(t);
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'practice-final-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'key');
  fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const open = t.mock.method(fs, 'openSync');
  const signing = t.mock.method(crypto, 'sign');
  t.after(() => { open.mock.restore(); signing.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time(86400000)) });
  for (const mode of ['before', 'after', 'expired', 'control']) {
    t.mock.timers.setTime(Date.parse(time(86400000)));
    open.mock.resetCalls();
    signing.mock.resetCalls();
    let checks = 0;
    const run = () => signReceipt(example(), digest('private report'), key, () => {
      checks++;
      assert.equal(signing.mock.callCount(), checks - 1);
      if (mode === (checks === 1 ? 'before' : 'after')) throw Error('changed evidence');
      if (checks === 2 && mode === 'expired') t.mock.timers.setTime(Date.parse(time(86400001)));
    });
    if (mode === 'control') assert.deepEqual(check(run()), card());
    else assert.throws(run, mode === 'expired' ? assert.AssertionError : /changed evidence/);
    assert.equal(checks, mode === 'before' ? 1 : 2);
    assert.equal(open.mock.calls.filter(c => c.arguments[0] === key).length, Number(mode !== 'before'));
    assert.equal(signing.mock.callCount(), Number(mode !== 'before'));
  }
});

test('A07 permits new trials only until the reviewed run list is fixed for signing', t => {
  if (process.platform !== 'linux') return;
  mockAuthority(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time(86400000)) });
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'practice-runs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = join(root, 'key');
  fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  for (const changeAt of [0, 1, 2]) {
    const dir = fs.mkdtempSync(join(root, 'runs-')), files = new PracticeFiles();
    files.trackDirectory(dir);
    const names = plan.map((_, i) => 'run-' + i).reverse();
    for (const name of names) {
      fs.mkdirSync(join(dir, name));
      files.recheck();
    }
    files.trackDirectory(dir, names);
    let checks = 0;
    const issue = () => signReceipt(example(), digest('private report'), key, () => {
      if (++checks === changeAt) fs.mkdirSync(join(dir, 'unreviewed'));
      files.recheck();
    });
    if (changeAt) assert.throws(issue, /Practice runs changed/);
    else assert.deepEqual(check(issue()), card());
    assert.equal(checks, changeAt || 2);
  }
});

test('A07 keeps new practice files outside the checkout and out of evidence trees', t => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'practice-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data'), path = join(dir, 'report');
  for (const file of [join(dir, 'absent', 'report'), join(data, 'runs'), join(data, 'practice-policy')]) {
    assert.throws(() => prepareLive(data, file));
    assert.ok(!fs.existsSync(data));
  }
  const report = prepareLive(data, path);
  for (const file of [resolve('docs', 'new.json'), resolve('dist', 'new.json'), data, path + sep,
    join(dir, 'missing', 'file'), join(data, 'runs'), join(data, 'practice-policy')]) {
    assert.throws(() => prepareLive(data, file));
    assert.throws(() => prepareOutput(file, data));
  }
  assert.throws(() => prepareLive(resolve('docs', 'data'), path));
  assert.throws(() => prepareLive(path, path));
  report.write('first');
  assert.throws(() => prepareOutput(path, data));
  assert.throws(() => report.write('second'));
  assert.equal(fs.readFileSync(path, 'utf8'), 'first');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  const receipt = prepareOutput(join(dir, 'receipt'), data);
  receipt.write('public');
  assert.equal(fs.readFileSync(join(dir, 'receipt'), 'utf8'), 'public');
  const nested = join(dir, 'nested');
  prepareLive(nested, join(nested, 'report')).write('local');
  assert.throws(() => prepareLive(nested, join(dir, 'another')));
});

test('A07 refuses dangling links, replaced directories and occupied outputs before writing', t => {
  if (process.platform !== 'linux') return;
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'practice-change-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), dir = join(root, 'out'), alias = join(root, 'alias');
  const file = join(dir, 'new');
  fs.mkdirSync(dir);
  fs.symlinkSync(resolve('docs'), alias);
  const live = prepareLive(data, file);
  assert.throws(() => prepareLive(join(alias, 'data'), file));
  assert.throws(() => prepareOutput(join(alias, 'file'), data));
  fs.symlinkSync(join(root, 'dangling'), file);
  assert.throws(() => prepareOutput(file, data));
  assert.throws(() => live.check());
  fs.unlinkSync(file);
  const output = prepareOutput(file, data);
  fs.writeFileSync(file, 'keep');
  assert.throws(() => output.write('other'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  fs.renameSync(dir, join(root, 'old'));
  fs.mkdirSync(dir);
  assert.throws(() => output.write('other'));
  const later = prepareLive(data, file);
  fs.chmodSync(data, 0o755);
  assert.throws(() => later.check());
  fs.renameSync(data, join(root, 'old-data'));
  fs.mkdirSync(data, { mode: 0o700 });
  assert.throws(() => later.write('private'));
  assert.ok(!fs.existsSync(file));
});

test('A07 stops before a preflight with a lost destination and before writing into a replaced directory', async t => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'practice-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = join(dir, 'report'), first = join(dir, 'first'), second = join(dir, 'second');
  const policy = join(second, 'practice-policy');
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    fs.renameSync(policy, join(dir, 'original'));
    fs.mkdirSync(policy);
    return new Response('sample', { status: 404 });
  });
  t.mock.method(console, 'error', () => {});
  const output = prepareLive(first, report);
  fs.writeFileSync(report, 'occupied');
  await assert.rejects(permission(first, { live: true, checkOutput: output.check }));
  assert.equal(fetch.mock.callCount(), 0);
  const next = prepareLive(second, join(dir, 'another'));
  await assert.rejects(permission(second, { live: true, checkOutput: next.check }));
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(policy), []);
  assert.equal(fs.readFileSync(report, 'utf8'), 'occupied');
});

test('A07 checks every SDK runtime version against the source lock before live or offline use', () => {
  const { packages } = JSON.parse(readFileSync('package-lock.json'));
  const installed = installedVersions();
  checkPracticeVersions(installed, packages);
  assert.equal(Object.keys(installed).length, 12);
  for (const name of Object.keys(installed)) {
    const missing = { ...installed };
    delete missing[name];
    assert.throws(() => checkPracticeVersions(missing, packages), name);
    for (const value of ['unavailable', '0.0.0-test', null])
      assert.throws(() => checkPracticeVersions({ ...installed, [name]: value }, packages), name);
    if (name !== 'node') {
      const path = 'node_modules/' + name;
      assert.throws(() => checkPracticeVersions(installed, { ...packages, [path]: { version: '0.0.0' } }), path);
    }
  }
  assert.throws(() => checkPracticeVersions({ ...installed, other: '1.0.0' }, packages));
});

test('A07 rechecks the live candidate after waiting and before each preflight request', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'practice-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1700000000000 });
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('missing', { status: 404 }));
  const times = [];
  const checkCandidate = () => {
    times.push(Date.now());
    if (times.length > 1) throw Error('candidate changed');
  };
  const stopped = assert.rejects(permission(dir, { live: true, checkCandidate }), /candidate changed/);
  await turn();
  assert.deepEqual(times, [1700000000000]);
  t.mock.timers.tick(3100);
  await stopped;
  assert.deepEqual(times, [1700000000000, 1700000003100]);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(join(dir, 'practice-policy')), ['catalog-rules']);
});

test('A07 requires local storage, the HTTP client and both verified browser launches before live access', () => {
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const lock = JSON.parse(readFileSync(platform === 'linux-x64' ? 'browsers.lock.json' : 'browser-locks/' + platform + '.json'));
    const [os, architecture] = platform.split('-');
    const inputs = { platform, versions: { impit: 'pinned' } };
    for (const chromium of ['chromium-headless', 'chromium-full']) {
      const manifest = {};
      const doctor = { platform: os, architecture, node_supported: true, storage_available: true,
        versions: { ...inputs.versions }, data_directory: { checked: true, writable: true },
        backends: { impit: { available: true } } };
      for (const [name, build] of [['chromium', chromium], ['camoufox', 'camoufox']]) {
        const directory = join(tmpdir(), build);
        manifest[name] = { build, directory };
        doctor.backends[name] = { available: true, launch_verified: true, request_guard_verified: true,
          path: join(directory, lock.builds[build].executable), version: lock.builds[build].version };
      }
      const sample = { doctor, manifest, lock };
      checkPracticeRuntime(doctor, manifest, lock, inputs);
      const reject = change => {
        const row = structuredClone(sample);
        change(row);
        assert.throws(() => checkPracticeRuntime(row.doctor, row.manifest, row.lock, inputs), String(change));
      };
      for (const change of [
        s => s.doctor.node_supported = false, s => s.doctor.storage_available = false,
        s => s.doctor.data_directory.checked = false, s => s.doctor.data_directory.writable = null,
        s => s.doctor.backends.impit.available = false, s => s.doctor.versions.impit = 'changed',
        s => s.lock.platform = 'other', s => s.doctor.architecture = 'other',
        s => s.lock.builds['chromium-headless'].version = 'different-from-receipt',
      ]) reject(change);
      for (const name of ['chromium', 'camoufox']) {
        reject(s => delete s.manifest[name]);
        reject(s => s.manifest[name].build = 'wrong');
        for (const field of ['available', 'launch_verified', 'request_guard_verified', 'version', 'path'])
          reject(s => delete s.doctor.backends[name][field]);
      }
    }
  }
});
