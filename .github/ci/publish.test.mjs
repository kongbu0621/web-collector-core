import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha } from './evidence.mjs';
import { buildDigest, testsDigest } from './core.mjs';
import { fixture } from './network-fixture.mjs';
import { checkPublication, verifiedSummary } from './publish.mjs';
import { readResult } from './replay.mjs';
import { accepts, browserOutcomes, checkedOutcome, evaluate, renderSummary, verify } from './report.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };
import { complete, link, reviewedCoreSha256 } from './trace.mjs';

// A completed browser job from attempt 1 is still valid on attempt 2.
const build = buildDigest(), tests = testsDigest(), packageSha256 = sha('pkg');
const dependencies = sha(readFileSync('package-lock.json')), lock = sha(readFileSync('browsers.lock.json'));
const inputs = { head: 'a'.repeat(40), run: '42', build, tests, dependencies, packageSha256 };
const browserBytes = JSON.stringify({ attempt: '1', consumer: { sha256: packageSha256 },
  inputs: { head: inputs.head, run: inputs.run, node: process.version, platform: 'linux-x64',
    files: Object.keys(policy.browserFiles).sort(), build, testsSha256: tests, lock } });
const networkInputs = { ...inputs, attempt: '1', browserReport: sha(browserBytes),
  node: process.version, platform: 'linux-x64', lock };
const networkBytes = JSON.stringify({ inputs: networkInputs, measurement: fixture() });
const env = {
  GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'example/project',
  GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_EVENT_NAME: 'pull_request', REQUIRE_RELEASE: 'false', INCLUDE_STABILITY: 'false',
  ARCHIVE_OUTCOME: 'success', ARCHIVE_ID: '7', ARCHIVE_URL: 'https://github.com/example/project/actions/runs/42/artifacts/7',
  BROWSER_OUTCOME: 'success', REGRESSION_OUTCOME: 'success', NETWORK_OUTCOME: 'success',
  BROWSER_SHA256: sha(browserBytes), NETWORK_SHA256: sha(networkBytes),
};
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'report-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'browsers'));
  writeFileSync(join(dir, 'browsers/browsers.json'), browserBytes);
  writeFileSync(join(dir, 'browsers/network.json'), networkBytes);
  return dir;
}

// Synthetic step outputs with raw A28 evidence, no release pass.
function report(stability = false, strict = false, receipt = '', outcomes = {}) {
  const head = env.GITHUB_SHA, run = env.GITHUB_RUN_ID;
  const index = new Map();
  for (const row of Object.values(anchors)) for (const [file, names] of Object.entries(row.tests))
    index.set(file, [...(index.get(file) ?? []), ...names.map(name => [name, 'test'])]);
  const review = { status: 'PASS' };
  const data = {
    baseline: { head, testsSha256: tests, node: process.version,
      sha256: { 'package-lock.json': dependencies, 'browsers.lock.json': lock } },
    core: { build, testsSha256: tests, trace: { coreSha256: reviewedCoreSha256, ...link(index) }, files: 1, pass: 1 },
    consumer: { sha256: packageSha256, review, candidate: { lock: dependencies }, checks: 1 },
    browsers: { attempt: '1', reportSha256: sha(browserBytes), lock, build, testsSha256: tests,
      consumer: { sha256: packageSha256, checks: 1 }, review,
      probes: { chromium: { version: '1' }, camoufox: { version: '2' } }, files: 1, pass: 1 },
    windows: { attempt: '2', inputs: { ...inputs }, host: { release: '10' }, cases: 1, review },
    network: { inputs: { ...networkInputs }, reportSha256: sha(networkBytes), pages: { http: 4, browser: 4, stealth: 4 },
      samples: 2, packets: 40, processes: 5, loopbackObservations: 10, externalObservations: 0, offLoopbackPackets: 0 },
    stability: { attempt: '2', inputs: { ...inputs } },
  };
  const steps = Object.fromEntries(evaluate({}, {}, stability).checks.map(({ id }) => [id, { outcome: outcomes[id] ?? 'success' }]));
  const validators = Object.fromEntries(Object.keys(steps).map(id => [id, () => ({ reportSha256: sha(id), ...data[id] })]));
  return { head, run, attempt: '2', event: stability ? 'workflow_dispatch' : 'pull_request',
    baseline: policy.baseline, rf4: policy.rf4, requireRelease: strict, ...evaluate(steps, validators, stability, receipt) };
}

// Keep real A28 files. Other jobs have independent synthetic results.
function publishFixture(dir, job, overrides = {}, recheck = head => assert.equal(head, inputs.head)) {
  const stability = job.INCLUDE_STABILITY === 'true';
  const validators = verify(dir, job.GITHUB_SHA, job.GITHUB_RUN_ID, job.GITHUB_RUN_ATTEMPT, stability);
  for (const row of report(stability).checks) {
    if (row.id !== 'network' && row.evidence) validators[row.id] = () => row.evidence;
  }
  return checkPublication(dir, job, { ...validators, ...overrides }, recheck);
}

test('A07 publication binds the dispatch input and preserves only a sanitized failure', t => {
  const dir = temporary(t);
  function publish(result, token, outcome) {
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /private fixture/);
    writeFileSync(join(dir, 'result.json'), text);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    return publishFixture(dir, { ...env, REPORT_OUTCOME: outcome, REPORT_SHA256: sha(text),
      GITHUB_EVENT_NAME: 'workflow_dispatch', INCLUDE_STABILITY: 'true', A07_RECEIPT: token });
  }
  const input = 'private fixture';
  const missing = report(true);
  assert.match(publish(missing, '', 'success'), /Release BLOCKED/);
  assert.throws(() => publish(missing, input, 'success'), /A07 workflow input/);
  const invalid = report(true, false, input);
  assert.equal(invalid.ci, 'PASS');
  assert.equal(invalid.release, 'FAIL');
  assert.equal(accepts(invalid, false, true), false);
  assert.doesNotMatch(publish(invalid, input, 'failure'), /private fixture/);
  assert.throws(() => publish(invalid, '', 'failure'), /A07 workflow input/);
  assert.throws(() => publish(invalid, input, 'success'), /step outcome/);
  invalid.event = 'pull_request';
  assert.equal(accepts(invalid, false, true), false);
});

test("only this attempt's verified result and matching summary may be published", t => {
  const dir = temporary(t);
  const result = report();
  const json = join(dir, 'result.json'), md = join(dir, 'summary.md');
  const publish = changes => publishFixture(dir, {
    ...env, REPORT_OUTCOME: 'success', REPORT_SHA256: sha(JSON.stringify(result)), ...changes,
  });
  writeFileSync(md, renderSummary(result));
  assert.throws(() => publish(), /ENOENT/);
  writeFileSync(json, JSON.stringify(result));
  assert.ok(publish().includes(env.ARCHIVE_URL));
  for (const changed of [
    { REPORT_SHA256: undefined }, { REPORT_OUTCOME: 'failure' }, { REPORT_OUTCOME: 'cancelled' },
    { ARCHIVE_OUTCOME: 'failure' }, { ARCHIVE_URL: '' }, { ARCHIVE_URL: env.ARCHIVE_URL.replace('/42/', '/41/') },
    { ARCHIVE_ID: '' }, { ARCHIVE_ID: '8' }, { ARCHIVE_URL: env.ARCHIVE_URL + '0' },
    { GITHUB_SHA: 'b'.repeat(40) }, { GITHUB_RUN_ID: '43' }, { GITHUB_RUN_ATTEMPT: '3' },
    { GITHUB_EVENT_NAME: 'push' }, { REQUIRE_RELEASE: 'true' },
  ]) assert.throws(() => publish(changed));
  writeFileSync(json, '{}');
  assert.throws(() => publish(), /report output/);
  writeFileSync(json, JSON.stringify(result));
  writeFileSync(md, renderSummary(result).replace('Release BLOCKED', 'Release PASS'));
  assert.throws(() => publish(), /Summary differs/);
  Object.assign(result, report(true, true));
  writeFileSync(json, JSON.stringify(result));
  writeFileSync(md, renderSummary(result));
  const strict = { REQUIRE_RELEASE: 'true', INCLUDE_STABILITY: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' };
  assert.throws(() => publish(strict), /step outcome/);
  assert.match(publish({ ...strict, REPORT_OUTCOME: 'failure' }), /CI PASS · Release BLOCKED/);
});

test('strict decisions recompute every release check even with all fifty labels green', () => {
  const original = report(true, true);
  assert.equal(original.ci, 'PASS');
  assert.equal(original.release, 'BLOCKED');
  assert.equal(accepts(original, true), false);
  const altered = structuredClone(original);
  altered.release = 'PASS';
  for (const row of altered.releaseChecks) row.status = 'PASS';
  for (const group of Object.values(altered.coverage)) for (const id of Object.keys(group)) group[id] = 'PASS';
  assert.ok(complete(altered.coverage));
  assert.equal(accepts(altered, true), false);
  for (const row of altered.releaseChecks) {
    const without = altered.releaseChecks.filter(c => c !== row);
    assert.equal(accepts({ ...altered, releaseChecks: without }, true), false, row.id);
  }
  assert.equal(accepts({ ...altered, checks: altered.checks.filter(c => c.id !== 'stability') }, true), false);
  assert.equal(accepts(original, false), false);
});

test('publication rejects rewritten summaries, duplicate rows and substituted candidates even with a new digest', t => {
  const dir = temporary(t);
  const source = report(true);
  function publish(change, overrides = {}) {
    const r = structuredClone(source);
    change(r, Object.fromEntries(r.checks.map(c => [c.id, c.evidence])));
    const bytes = JSON.stringify(r);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(r));
    return publishFixture(dir, { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', INCLUDE_STABILITY: 'true',
      REPORT_OUTCOME: 'success', REPORT_SHA256: sha(bytes), ...overrides });
  }
  assert.match(publish(() => {}), /CI PASS · Release BLOCKED/);
  for (const change of [
    r => r.checks.push({ id: 'core', status: 'FAIL' }),
    r => r.checks.pop(),
    r => r.checks[0].status = 'NOT_RUN',
    r => r.releaseChecks.pop(),
    r => r.releaseChecks.push(r.releaseChecks[0]),
    r => r.releaseChecks.find(c => c.id.startsWith('A07 ')).status = 'PASS',
    r => r.coverage.functions.F05 = 'PASS',
    r => r.release = 'PASS',
    (r, e) => e.consumer.sha256 = sha('other'),
    (r, e) => e.browsers.consumer.sha256 = sha('other'),
    (r, e) => e.windows.inputs.run = '41',
    (r, e) => e.stability.inputs.packageSha256 = sha('other'),
    (r, e) => e.network.inputs.browserReport = sha('other'),
    (r, e) => e.browsers.lock = sha('other'),
    (r, e) => e.baseline.sha256['browsers.lock.json'] = sha('other'),
    (r, e) => e.core.build = sha('other'),
    (r, e) => e.windows.attempt = '3',
    (r, e) => e.stability.attempt = '1',
    (r, e) => e.network.inputs.attempt = '2',
    (r, e) => delete e.schemas.reportSha256,
    (r, e) => {
      e.core.trace.acceptance.A07.checks = ['core'];
      r.coverage.acceptance.A07 = 'PASS';
      r.coverage.functions.F05 = r.coverage.functions.F06 = 'PASS';
    },
  ]) assert.throws(() => publish(change), undefined, String(change));
  assert.throws(() => publish(() => {}, { INCLUDE_STABILITY: 'false' }));
  assert.throws(() => publish(r => r.release = 'PASS', { REPORT_OUTCOME: 'failure' }));
});

test('A28 publication rejects contradictory measurements even with a matching report digest', t => {
  const dir = temporary(t);
  const original = report();
  writeFileSync(join(dir, 'summary.md'), renderSummary(original));
  const publish = result => {
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    return publishFixture(dir, { ...env, REPORT_OUTCOME: 'success', REPORT_SHA256: sha(bytes) });
  };
  assert.match(publish(original), /No off-loopback packets/);
  for (const change of [
    n => n.pages.http--, n => n.pages.browser--, n => n.pages.stealth--,
    n => n.externalObservations++, n => n.offLoopbackPackets++, n => delete n.offLoopbackPackets,
    n => n.packets = 0, n => n.processes = 3, n => n.samples = 0, n => n.loopbackObservations = 0,
    n => n.samples = '1', n => n.packets = Number.MAX_SAFE_INTEGER + 1,
    n => n.inputs.lock = sha('other'), n => n.inputs.platform = 'linux-arm64', n => n.inputs.node = 'v0.0.0',
    n => n.denied_live = 1, n => n.inputs.extra = true,
  ]) {
    const edited = structuredClone(original);
    change(edited.checks.find(c => c.id === 'network').evidence);
    assert.equal(accepts(edited, false), false, String(change));
    assert.throws(() => renderSummary(edited), undefined, String(change));
    assert.throws(() => publish(edited), undefined, String(change));
  }
  const failed = structuredClone(original);
  const step = failed.checks.find(c => c.id === 'network');
  step.status = 'FAIL';
  assert.throws(() => renderSummary(failed), /Unexpected A28 evidence/);
  delete step.evidence;
  assert.doesNotMatch(renderSummary(failed), /No off-loopback packets/);
});

test('A28 summary and replay retain integer count syntax even with a recomputed digest', t => {
  const dir = temporary(t);
  const original = report();
  const { head, run, attempt, event } = original;
  writeFileSync(join(dir, 'summary.md'), renderSummary(original));
  const check = text => {
    const bytes = Buffer.from(text), digest = sha(bytes);
    writeFileSync(join(dir, 'result.json'), bytes);
    return [
      () => readResult(bytes, { head, run, attempt, event, mode: 'ci', digest }),
      () => publishFixture(dir, { ...env, REPORT_OUTCOME: 'success', REPORT_SHA256: digest }),
    ];
  };
  const json = JSON.stringify(original);
  for (const verify of check(json)) assert.doesNotThrow(verify);
  for (const [field, token] of [['samples', '2.0'], ['packets', '4e1'], ['offLoopbackPackets', '0E0']]) {
    const key = '"' + field + '":';
    const changed = json.replace(key + Number(token), key + token);
    assert.notEqual(changed, json);
    assert.deepEqual(JSON.parse(changed), original);
    for (const verify of check(changed)) assert.throws(verify, /number format in result.json/);
  }
});

test('A28 publication replays the original job files and fails closed on missing or replaced evidence', t => {
  const dir = temporary(t);
  const original = report();
  const publish = (result = original, changes = {}) => {
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    return publishFixture(dir, { ...env, REPORT_OUTCOME: 'success', REPORT_SHA256: sha(bytes), ...changes });
  };
  assert.match(publish(), /No off-loopback packets/);
  for (const [name, bytes] of [['network.json', networkBytes], ['browsers.json', browserBytes]]) {
    const file = join(dir, 'browsers', name);
    rmSync(file);
    assert.throws(() => publish(), undefined, name);
    writeFileSync(file, bytes + '\n');
    assert.throws(() => publish(), undefined, name);
    writeFileSync(file, bytes);
  }
  for (const key of ['NETWORK_SHA256', 'BROWSER_SHA256', 'NETWORK_OUTCOME', 'REGRESSION_OUTCOME', 'BROWSER_OUTCOME']) {
    for (const value of [undefined, key.endsWith('SHA256') ? sha('other') : 'failure'])
      assert.throws(() => publish(original, { [key]: value }), undefined, key);
  }
  for (const key of ['samples', 'packets', 'processes', 'loopbackObservations', 'reportSha256']) {
    const altered = structuredClone(original);
    const proof = altered.checks.find(c => c.id === 'network').evidence;
    if (key === 'reportSha256') proof[key] = sha('other');
    else proof[key]++;
    assert.throws(() => publish(altered), undefined, key);
  }
  assert.match(publish(), /No off-loopback packets/);
});

test('A28 release, matrix and summary agree when prerequisites fail or the audit does not run', t => {
  const dir = temporary(t);
  for (const [outcomes, expected] of [
    [{}, 'PASS'], [{ inputs: 'failure' }, 'FAIL'], [{ inputs: 'cancelled' }, 'BLOCKED'],
    [{ inputs: 'skipped' }, 'BLOCKED'], [{ core: 'failure' }, 'FAIL'], [{ core: 'skipped' }, 'BLOCKED'],
    [{ consumer: 'failure' }, 'FAIL'], [{ consumer: 'skipped' }, 'BLOCKED'], [{ browsers: 'cancelled' }, 'BLOCKED'],
    [{ network: 'skipped', browsers: 'failure' }, 'NOT_RUN'], [{ network: 'failure' }, 'FAIL'],
    [{ network: 'cancelled', consumer: 'failure' }, 'BLOCKED'],
  ]) {
    const r = report(false, false, '', outcomes);
    const label = JSON.stringify(outcomes);
    assert.equal(r.releaseChecks.find(c => c.id.startsWith('A28 ')).status, expected, label);
    if (outcomes.core) assert.equal(r.coverage, undefined);
    else assert.equal(r.coverage.acceptance.A28, expected, label);
    const bytes = JSON.stringify(r);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(r));
    const summary = publishFixture(dir, { ...env, REPORT_SHA256: sha(bytes),
      REPORT_OUTCOME: expected === 'PASS' ? 'success' : 'failure' });
    assert.equal(summary.includes('A28 verified'), expected === 'PASS', label);
    assert.ok(summary.includes('| A28 cloud independence audit | ' + expected + ' |'), label);
  }
});

test('A28 distinguishes skipped execution from unavailable evidence and contradictory success', t => {
  const dir = temporary(t);
  for (const [test, audit, download, expected] of [
    ['success', 'success', 'skipped', 'BLOCKED'],
    ['success', 'success', 'cancelled', 'BLOCKED'],
    ['success', 'success', 'failure', 'FAIL'],
    ['success', 'success', undefined, 'FAIL'],
    ['success', 'skipped', 'skipped', 'NOT_RUN'],
    ['success', 'cancelled', 'skipped', 'BLOCKED'],
    ['failure', 'success', 'skipped', 'FAIL'],
    ['skipped', 'success', 'cancelled', 'FAIL'],
    ['cancelled', 'success', 'skipped', 'FAIL'],
    [undefined, 'success', 'skipped', 'FAIL'],
  ]) {
    const job = { ...env, REGRESSION_OUTCOME: test, NETWORK_OUTCOME: audit };
    const pair = browserOutcomes(download && { outcome: download }, job);
    const r = report(false, false, '', { browsers: pair.browsers.outcome, network: pair.network.outcome });
    const row = r.checks.find(c => c.id === 'network');
    assert.equal(row.status, expected, JSON.stringify([test, audit, download]));
    assert.equal(row.evidence, undefined);
    assert.equal(r.coverage.acceptance.A28, expected);
    assert.equal(r.releaseChecks.find(c => c.id.startsWith('A28 ')).status, expected);
    const bytes = JSON.stringify(r);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(r));
    const summary = publishFixture(dir, { ...job, REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
    assert.ok(summary.includes('| A28 cloud independence audit | ' + expected + ' |'));
    assert.doesNotMatch(summary, /A28 verified/);
  }
});

test('A28 rejects inconsistent browser producer results and pins before publication', t => {
  const dir = temporary(t);
  const validators = verify(dir, inputs.head, inputs.run, '2');
  for (const overrides of [{ BROWSER_SHA256: undefined }, { BROWSER_SHA256: sha('another job') },
    ...[undefined, '', 'failure', 'skipped', 'cancelled'].map(REGRESSION_OUTCOME => ({ REGRESSION_OUTCOME }))]) {
    const job = { ...env, ...overrides };
    const pair = browserOutcomes({ outcome: 'success' }, job);
    const r = { head: inputs.head, run: inputs.run, attempt: '2', event: env.GITHUB_EVENT_NAME,
      baseline: policy.baseline, rf4: policy.rf4, requireRelease: false, ...evaluate(pair, validators) };
    const network = r.checks.find(c => c.id === 'network');
    assert.equal(network.status, 'FAIL', JSON.stringify(overrides));
    assert.equal(network.evidence, undefined);
    const bytes = JSON.stringify(r);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(r));
    const summary = verifiedSummary(dir, { ...job, REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
    assert.match(summary, /CI FAIL · Release FAIL/);
    assert.doesNotMatch(summary, /A28 verified/);
  }
});

test('G12 rechecks the source matrix when both directions of an A28 link are rewritten', () => {
  for (const outcomes of [{}, { inputs: 'failure' }]) {
    const r = report(false, false, '', outcomes);
    assert.equal(checkedOutcome(r, false, false), !outcomes.inputs);
    const proof = r.checks.find(c => c.id === 'core').evidence.trace;
    proof.acceptance.A28.related = proof.acceptance.A28.related.filter(id => id !== 'F20');
    proof.functions.F20.related = proof.functions.F20.related.filter(id => id !== 'A28');
    r.coverage.functions.F20 = r.coverage.acceptance.A30;
    assert.throws(() => checkedOutcome(r, false, false), /trace|links/i);
  }
});

test('A28 still binds the candidate and trace when an unrelated job fails', () => {
  const original = report(false, false, '', { windows: 'failure' });
  assert.equal(checkedOutcome(original, false, false), false);
  assert.match(renderSummary(original), /A28 verified/);
  for (const change of [
    e => e.core.build = sha('another build'),
    e => e.core.testsSha256 = sha('other tests'),
    e => e.core.trace.coreSha256 = sha('other labels'),
    e => delete e.core.trace.coreSha256,
    (e, r) => { delete e.core.trace; delete r.coverage; },
    e => e.consumer.candidate.lock = sha('other lock'),
    e => e.consumer.sha256 = sha('other package'),
    e => e.browsers.consumer.sha256 = sha('other package'),
    e => e.browsers.testsSha256 = sha('other tests'),
    e => e.browsers.build = sha('another build'),
    e => e.network.inputs.run = '41',
    e => e.network.inputs.head = 'b'.repeat(40),
  ]) {
    const r = structuredClone(original);
    change(Object.fromEntries(r.checks.map(c => [c.id, c.evidence])), r);
    assert.throws(() => checkedOutcome(r, false, false), undefined, String(change));
  }
});

test('A28 diagnostic summaries bind each available input and reject future attempts', () => {
  for (const failed of ['windows', 'inputs', 'core', 'browsers', 'consumer', 'baseline']) {
    const original = report(false, false, '', { [failed]: 'failure' });
    assert.equal(checkedOutcome(original, false, false), false);
    assert.equal(renderSummary(original).includes('A28 verified'), ['windows', 'baseline'].includes(failed));
    for (const change of [
      e => { e.network.inputs.attempt = '3'; if (e.browsers) e.browsers.attempt = '3'; },
      e => e.network.inputs.head = 'b'.repeat(40),
      e => e.network.inputs.run = '43',
      ...['dependencies', 'build', 'tests', 'packageSha256'].map(key => e => e.network.inputs[key] = sha('other')),
      ...(failed === 'baseline' ? [] : [
        e => e.baseline.head = 'b'.repeat(40),
        e => e.baseline.testsSha256 = sha('other'),
        e => e.baseline.sha256['package-lock.json'] = sha('other'),
      ]),
    ]) {
      const r = structuredClone(original);
      change(Object.fromEntries(r.checks.map(c => [c.id, c.evidence])));
      assert.throws(() => checkedOutcome(r, false, false), undefined, failed + ': ' + change);
      assert.throws(() => renderSummary(r), undefined, failed + ': ' + change);
    }
  }
});

test('publication requires raw files for each displayed pass even in a failed workflow', t => {
  const dir = temporary(t);
  const ids = Object.keys(verify(dir, inputs.head, inputs.run, '2', true));
  for (const id of ids.filter(name => name !== 'network')) {
    const outcomes = Object.fromEntries(ids.filter(name => name !== id).map(name => [name, 'skipped']));
    const result = report(true, false, '', outcomes);
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const job = { ...env, INCLUDE_STABILITY: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch',
      REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' };
    assert.throws(() => verifiedSummary(dir, job), new RegExp('reproduce ' + id), id);
  }
});

test('publication rechecks every successful receipt including the long run and the final checkout', t => {
  const dir = temporary(t);
  const source = report(true, true);
  const bytes = JSON.stringify(source);
  writeFileSync(join(dir, 'result.json'), bytes);
  writeFileSync(join(dir, 'summary.md'), renderSummary(source));
  const job = { ...env, INCLUDE_STABILITY: 'true', REQUIRE_RELEASE: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch',
    REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' };
  assert.match(publishFixture(dir, job), /CI PASS · Release BLOCKED/);
  for (const { id, evidence } of source.checks) {
    if (!evidence || id === 'network') continue;
    for (const verify of [undefined, () => ({ ...evidence, changed: true }), () => { throw new Error('private'); }]) {
      assert.throws(() => publishFixture(dir, job, { [id]: verify }), new RegExp('reproduce ' + id), id);
    }
  }
  assert.throws(() => publishFixture(dir, job, {}, () => { throw new Error('dirty'); }));
});

test('a step with no artifact cannot carry a copied receipt into an A28 summary', () => {
  for (const id of ['checkout', 'node', 'python', 'environment', 'build', 'rf4', 'inputs']) {
    const r = report();
    r.checks.find(c => c.id === id).evidence = r.checks.find(c => c.id === 'network').evidence;
    assert.throws(() => checkedOutcome(r, false, false), /Unexpected .* evidence/);
    assert.throws(() => renderSummary(r), /Unexpected .* evidence/);
  }
});

test('the publication command never prints an invalid report or appends a partial summary', t => {
  const cwd = temporary(t);
  const dir = join(cwd, 'artifacts/ci');
  mkdirSync(dir, { recursive: true });
  const output = join(cwd, 'summary');
  writeFileSync(output, 'previous\n');
  const marker = 'private-test-input';
  for (const bytes of ['{"' + marker + '":}', JSON.stringify({ ...report(), head: marker })]) {
    writeFileSync(join(dir, 'result.json'), bytes);
    const cmd = spawnSync(process.execPath, [fileURLToPath(new URL('./publish.mjs', import.meta.url))], {
      cwd, encoding: 'utf8', env: { ...process.env, ...env, REPORT_SHA256: sha(bytes),
        GITHUB_STEP_SUMMARY: output, REPORT_OUTCOME: 'success' },
    });
    assert.equal(cmd.status, 1);
    assert.ok(cmd.stderr && !(cmd.stdout + cmd.stderr).includes(marker));
    assert.equal(readFileSync(output, 'utf8'), 'previous\n');
  }
});

test('A29 replay keeps parser and child diagnostics out of the public report and stderr', t => {
  const dir = temporary(t);
  mkdirSync(join(dir, 'stability'));
  const marker = 'private-test-input';
  const run = `
    import { evaluate, verify } from './.github/ci/report.mjs';
    const [dir, sha256] = process.argv.slice(1);
    const steps = { stability: { outcome: 'success', outputs: { sha256 } } };
    const result = evaluate(steps, verify(dir, 'a'.repeat(40), '42', '1', true), true);
    console.log(JSON.stringify(result.checks.find(c => c.id === 'stability')));
  `;
  for (const bytes of ['{"' + marker + '":}', JSON.stringify({ inputs: marker })]) {
    writeFileSync(join(dir, 'stability/stability.json'), bytes);
    const cmd = spawnSync(process.execPath, ['--input-type=module', '-e', run, dir, sha(bytes)], { encoding: 'utf8' });
    assert.equal(cmd.status, 0);
    assert.equal(cmd.stderr, '');
    const row = JSON.parse(cmd.stdout);
    assert.equal(row.status, 'FAIL');
    assert.match(row.reason, /A29/);
    assert.ok(!cmd.stdout.includes(marker));
  }
});

test('publication rejects rewritten displayed counts with a matching summary and digest', t => {
  const dir = temporary(t);
  for (const outcomes of [{}, { inputs: 'failure' }, { network: 'skipped' }]) {
    const source = report(false, false, '', outcomes);
    function publish(r, changes) {
      const bytes = JSON.stringify(r);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(r));
      return publishFixture(dir, { ...env, REPORT_SHA256: sha(bytes),
        REPORT_OUTCOME: r.ci === 'PASS' ? 'success' : 'failure', ...changes });
    }
    assert.match(publish(source), /browser tests passed/);
    assert.throws(() => publish(source, { BROWSER_SHA256: sha('wrong job') }));
    assert.throws(() => publish(source, { REGRESSION_OUTCOME: 'skipped' }));
    for (const [id, field] of [['browsers', 'pass'], ['browsers', 'files'], ['core', 'pass'],
      ['core', 'files'], ['consumer', 'checks'], ['windows', 'cases']]) {
      const edited = structuredClone(source);
      edited.checks.find(c => c.id === id).evidence[field]++;
      assert.throws(() => publish(edited), new RegExp('reproduce ' + id));
    }
  }
});

test('unsuccessful checks cannot retain evidence or display stale counts', () => {
  const passed = report();
  for (const id of ['core', 'browsers', 'consumer', 'windows']) {
    for (const outcome of ['skipped', 'cancelled', 'failure']) {
      const r = report(false, false, '', { [id]: outcome });
      assert.equal(checkedOutcome(r, false, false), false);
      r.checks.find(c => c.id === id).evidence = passed.checks.find(c => c.id === id).evidence;
      assert.throws(() => renderSummary(r), /Unexpected .* evidence/);
      assert.throws(() => checkedOutcome(r, false, false), /Unexpected .* evidence/);
    }
  }
});

test('A28 verifies the browser candidate even if both job digests are recomputed', t => {
  const dir = temporary(t);
  const validators = verify(dir, inputs.head, inputs.run, '2');
  const check = (raw, packageHash = packageSha256) => {
    const network = JSON.parse(networkBytes);
    network.inputs.browserReport = sha(raw);
    network.inputs.packageSha256 = packageHash;
    const bytes = JSON.stringify(network);
    writeFileSync(join(dir, 'browsers/browsers.json'), raw);
    writeFileSync(join(dir, 'browsers/network.json'), bytes);
    const steps = browserOutcomes({ outcome: 'success' }, { ...env, BROWSER_SHA256: sha(raw), NETWORK_SHA256: sha(bytes) });
    const result = evaluate(steps, validators);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    return result.checks.find(c => c.id === 'network').status;
  };
  assert.equal(check(browserBytes), 'PASS');
  for (const key of Object.keys(JSON.parse(browserBytes).inputs)) {
    const changed = JSON.parse(browserBytes);
    changed.inputs[key] = key === 'files' ? [] : 'different';
    assert.equal(check(JSON.stringify(changed)), 'FAIL', key);
  }
  const changed = JSON.parse(browserBytes);
  changed.consumer.sha256 = 'private';
  assert.equal(check(JSON.stringify(changed), 'private'), 'FAIL');
  assert.equal(check('private'), 'FAIL');
  assert.equal(check(browserBytes), 'PASS');
});

test('A28 validation reports malformed input without quoting observer data', t => {
  const dir = temporary(t);
  const validators = verify(dir, inputs.head, inputs.run, '2');
  const check = bytes => {
    writeFileSync(join(dir, 'browsers/network.json'), bytes);
    return evaluate(browserOutcomes({ outcome: 'success' }, { ...env, NETWORK_SHA256: sha(bytes) }), validators)
      .checks.find(c => c.id === 'network');
  };
  assert.equal(check(networkBytes).status, 'PASS');
  const marker = 'private-fixture-value';
  const changed = change => {
    const entry = JSON.parse(networkBytes);
    const obs = JSON.parse(entry.measurement.observer);
    change(obs);
    entry.measurement.observer = JSON.stringify(obs) + '\n';
    return JSON.stringify(entry);
  };
  for (const bytes of [marker, networkBytes.replace('"off4":1', '"off4":1.0'),
    networkBytes.replace('"status":0', '"status":0e0'), changed(o => o.platform = marker),
    changed(o => o.detail.workload = marker + '\n'), changed(o => o.detail.samples[0].pids = [marker])]) {
    const result = check(bytes);
    assert.equal(result.status, 'FAIL');
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.match(result.reason, /A28/);
  }
});

test('completed failure reports survive publication but interrupted reports do not', t => {
  const cwd = temporary(t);
  const output = join(cwd, 'output');
  const script = fileURLToPath(new URL('./report.mjs', import.meta.url));
  const run = steps => {
    writeFileSync(output, '');
    const cmd = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8',
      env: { ...process.env, ...env, CORE_OUTCOME: 'failure', STEP_RESULTS: steps, GITHUB_OUTPUT: output } });
    assert.equal(cmd.status, 1, cmd.stderr);
    return readFileSync(output, 'utf8');
  };
  const dir = join(cwd, 'artifacts/ci');
  const receipt = run('{}');
  const digest = sha(readFileSync(join(dir, 'result.json')));
  assert.equal(receipt, 'sha256=' + digest + '\n');
  const failed = { ...env, REPORT_OUTCOME: 'failure' };
  assert.match(verifiedSummary(dir, { ...failed, REPORT_SHA256: digest }), /CI FAIL · Release FAIL/);
  assert.equal(run('{'), '');
  assert.throws(() => verifiedSummary(dir, failed), /report output/);
});
