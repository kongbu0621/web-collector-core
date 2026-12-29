import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha } from './evidence.mjs';
import { checkPublication, verifiedSummary } from './publish.mjs';
import { accepts, evaluate, renderSummary, windowsOutcome } from './report.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };
import { complete, link } from './trace.mjs';

const env = {
  GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'example/project',
  GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_EVENT_NAME: 'pull_request', REQUIRE_RELEASE: 'false', INCLUDE_STABILITY: 'false',
  ARCHIVE_OUTCOME: 'success', ARCHIVE_ID: '7', ARCHIVE_URL: 'https://github.com/example/project/actions/runs/42/artifacts/7',
};
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'report-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Synthetic step outputs exercise the summary only. No raw archive or release
// pass is supplied by this fixture.
function report(stability = false, strict = false, receipt = '', overrides = {}) {
  const head = env.GITHUB_SHA, run = env.GITHUB_RUN_ID;
  const build = sha('dist'), tests = sha('tests'), dependencies = sha('dependencies'), packageSha256 = sha('pkg');
  const inputs = { head, run, build, tests, dependencies, packageSha256 };
  const index = new Map();
  for (const row of Object.values(anchors)) for (const [file, names] of Object.entries(row.tests))
    index.set(file, [...(index.get(file) ?? []), ...names.map(name => [name, 'test'])]);
  const review = { status: 'PASS' };
  const data = {
    baseline: { head, testsSha256: tests, sha256: { 'package-lock.json': dependencies } },
    core: { build, testsSha256: tests, trace: link(index), files: 1, pass: 1 },
    consumer: { sha256: packageSha256, review, candidate: { lock: dependencies }, checks: 1 },
    browsers: { attempt: '1', build, testsSha256: tests, consumer: { sha256: packageSha256, checks: 1 }, review,
      probes: { chromium: { version: '1' }, camoufox: { version: '2' } }, files: 1, pass: 1 },
    windows: { attempt: '2', inputs: { ...inputs }, host: { release: '10' }, cases: 1, review },
    network: { inputs: { ...inputs, attempt: '1', browserReport: sha('browsers') }, samples: 1, packets: 1 },
    stability: { attempt: '2', inputs: { ...inputs } },
  };
  const steps = Object.fromEntries(evaluate({}, {}, stability).checks.map(({ id }) => [id, { outcome: 'success' }]));
  Object.assign(steps, overrides);
  const validators = Object.fromEntries(Object.keys(steps).map(id => [id, () => ({ reportSha256: sha(id), ...data[id] })]));
  return { head, run, attempt: '2', event: stability ? 'workflow_dispatch' : 'pull_request',
    baseline: policy.baseline, rf4: policy.rf4, requireRelease: strict, ...evaluate(steps, validators, stability, receipt) };
}

function publishFixture(dir, input) {
  const proof = report().checks.find(c => c.id === 'windows').evidence;
  return checkPublication(dir, {
    WINDOWS_OUTCOME: 'success', WINDOWS_DOWNLOAD_OUTCOME: 'success', WINDOWS_SHA256: sha('windows'), ...input,
  }, { windows: outputs => {
    assert.equal(outputs.sha256, proof.reportSha256);
    return proof;
  } });
}

test('Windows summary rechecks the original job, transfer and receipt even in a failed run', t => {
  const dir = temporary(t);
  for (const otherFailure of [false, true]) {
    const result = report(false, false, '', otherFailure ? { inputs: { outcome: 'failure' } } : {});
    const show = (overrides = {}) => {
      const bytes = JSON.stringify(result);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(result));
      return publishFixture(dir, { ...env, REPORT_SHA256: sha(bytes),
        REPORT_OUTCOME: otherFailure ? 'failure' : 'success', ...overrides });
    };
    assert.match(show(), /Windows x64 10, 1 native cases/);
    for (const override of [
      { WINDOWS_SHA256: '' }, { WINDOWS_SHA256: sha('other') }, { WINDOWS_OUTCOME: 'failure' },
      { WINDOWS_OUTCOME: 'skipped' }, { WINDOWS_DOWNLOAD_OUTCOME: 'cancelled' }, { WINDOWS_DOWNLOAD_OUTCOME: '' },
    ]) assert.throws(() => show(override), /Windows evidence/);
    result.checks.find(c => c.id === 'windows').evidence.cases++;
    assert.throws(() => show(), /Windows evidence/);
  }
});

test('Windows distinguishes a skipped job from unavailable evidence across the matrix and summary', t => {
  const dir = temporary(t);
  for (const [job, download, expected] of [
    ['skipped', 'skipped', 'NOT_RUN'], ['cancelled', 'skipped', 'BLOCKED'],
    ['failure', 'skipped', 'FAIL'], ['success', 'failure', 'FAIL'],
    ['success', 'skipped', 'BLOCKED'], ['success', 'cancelled', 'BLOCKED'],
    ['success', undefined, 'FAIL'], ['success', 'unknown', 'FAIL'],
    [undefined, 'success', 'FAIL'], ['unknown', 'success', 'FAIL'],
  ]) {
    const input = { ...env, WINDOWS_OUTCOME: job, WINDOWS_DOWNLOAD_OUTCOME: download };
    const windows = windowsOutcome(download && { outcome: download }, input);
    assert.equal(windows.outputs, undefined);
    const result = report(false, false, '', { windows });
    const row = result.checks.find(c => c.id === 'windows');
    assert.deepEqual(row, { id: 'windows', status: expected });
    assert.equal(result.coverage.acceptance.A02, expected);
    assert.equal(result.coverage.acceptance.A17, expected);
    assert.equal(result.coverage.acceptance.A30, expected === 'NOT_RUN' ? 'BLOCKED' : expected);
    assert.equal(result.releaseChecks.find(c => c.id.startsWith('Windows ')).status, expected);
    const publish = () => {
      const bytes = JSON.stringify(result);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(result));
      return publishFixture(dir, { ...input, REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
    };
    const text = publish();
    assert.doesNotMatch(text, /native cases across three backends/);
    assert.ok(text.includes('| Windows x86_64 locked builds and native acceptance | ' + expected + ' |'));
    row.evidence = report().checks.find(c => c.id === 'windows').evidence;
    assert.throws(publish, /Windows evidence/);
  }
});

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
