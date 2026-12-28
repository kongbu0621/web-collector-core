import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha } from './evidence.mjs';
import { verifiedSummary } from './publish.mjs';
import { accepts, checkWorkflowChecks, evaluate, renderSummary, workflowSteps } from './report.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };
import { complete, link } from './trace.mjs';

const env = {
  GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'example/project',
  GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_EVENT_NAME: 'pull_request', REQUIRE_RELEASE: 'false', INCLUDE_STABILITY: 'false',
  ARCHIVE_OUTCOME: 'success', ARCHIVE_ID: '7', ARCHIVE_URL: 'https://github.com/example/project/actions/runs/42/artifacts/7',
};

function workflow() {
  const steps = Object.fromEntries(evaluate({}, {}, true).checks.filter(c => c.id !== 'network')
    .map(({ id }) => [id, { outcome: 'success', outputs: { sha256: sha(id) } }]));
  return { ...env, STEP_RESULTS: JSON.stringify(steps), CORE_OUTCOME: 'success',
    WINDOWS_OUTCOME: 'success', WINDOWS_SHA256: sha('windows'),
    BROWSER_OUTCOME: 'success', REGRESSION_OUTCOME: 'success', BROWSER_SHA256: sha('browsers'),
    NETWORK_OUTCOME: 'success', NETWORK_SHA256: sha('network'),
    STABILITY_OUTCOME: 'success', STABILITY_SHA256: sha('stability') };
}
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'report-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Synthetic step outputs exercise the summary only. No raw archive or release
// pass is supplied by this fixture.
function report(stability = false, strict = false, receipt = '') {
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
  const validators = Object.fromEntries(Object.keys(steps).map(id =>
    [id, () => id === 'core' ? data.core : { reportSha256: sha(id), ...data[id] }]));
  return { head, run, attempt: '2', event: stability ? 'workflow_dispatch' : 'pull_request',
    baseline: policy.baseline, rf4: policy.rf4, requireRelease: strict, ...evaluate(steps, validators, stability, receipt) };
}

test('A07 publication binds the dispatch input and preserves only a sanitized failure', t => {
  const dir = temporary(t);
  function publish(result, token, outcome) {
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /private fixture/);
    writeFileSync(join(dir, 'result.json'), text);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    return verifiedSummary(dir, { ...workflow(), REPORT_OUTCOME: outcome, REPORT_SHA256: sha(text),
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
  const publish = changes => verifiedSummary(dir, {
    ...workflow(), REPORT_OUTCOME: 'success', REPORT_SHA256: sha(JSON.stringify(result)), ...changes,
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
    return verifiedSummary(dir, { ...workflow(), GITHUB_EVENT_NAME: 'workflow_dispatch', INCLUDE_STABILITY: 'true',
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
  const failed = { ...env, REPORT_OUTCOME: 'failure', CORE_OUTCOME: 'failure', STEP_RESULTS: '{}' };
  assert.match(verifiedSummary(dir, { ...failed, REPORT_SHA256: digest }), /CI FAIL · Release FAIL/);
  assert.equal(run('{'), '');
  assert.throws(() => verifiedSummary(dir, failed), /report output/);
});

test('publication binds every check to the workflow outcomes and independent step digests', t => {
  const dir = temporary(t);
  for (const long of [false, true]) {
    const result = report(long);
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const inputs = { ...workflow(), INCLUDE_STABILITY: String(long), GITHUB_EVENT_NAME: result.event,
      REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'success' };
    const publish = changes => verifiedSummary(dir, { ...inputs, ...changes });
    assert.match(publish(), /CI PASS/);
    for (const STEP_RESULTS of [undefined, 'null', '[]', '{}', '{"core":{},"core":{}}'])
      assert.throws(() => publish({ STEP_RESULTS }));
    for (const { id, evidence } of result.checks) {
      if (id === 'network') continue; // Shares the browser download.
      const steps = JSON.parse(inputs.STEP_RESULTS);
      steps[id].outcome = 'failure';
      assert.throws(() => publish({ STEP_RESULTS: JSON.stringify(steps) }), undefined, id);
      if (evidence?.reportSha256 && !['windows', 'stability', 'browsers'].includes(id)) {
        steps[id] = { outcome: 'success', outputs: { sha256: sha('different') } };
        assert.throws(() => publish({ STEP_RESULTS: JSON.stringify(steps) }), /step digest differs/, id);
      }
    }
    for (const key of Object.keys(inputs).filter(k => /_(OUTCOME|SHA256)$/.test(k))) {
      if (key.startsWith('STABILITY_') && !long) {
        assert.match(publish({ [key]: undefined }), /CI PASS/);
        continue;
      }
      for (const value of [undefined, key.endsWith('_SHA256') ? sha('other') : 'cancelled'])
        assert.throws(() => publish({ [key]: value }), undefined, key);
    }
  }
});

test('workflow diagnostics distinguish validator rejection from a failed or skipped command', () => {
  const inputs = workflow();
  const validate = Object.fromEntries(report(true).checks.map(row => [row.id, () => row.evidence]));
  validate.schemas = () => { throw new Error('Invalid schema'); };
  for (const outcome of ['success', 'failure', 'cancelled', 'skipped']) {
    const steps = JSON.parse(inputs.STEP_RESULTS);
    steps.schemas.outcome = outcome;
    const source = { ...inputs, STEP_RESULTS: JSON.stringify(steps) };
    const { checks } = evaluate(workflowSteps(source, true), validate, true);
    const row = checks.find(c => c.id === 'schemas');
    assert.equal(row.status, { success: 'FAIL', failure: 'FAIL', cancelled: 'BLOCKED', skipped: 'NOT_RUN' }[outcome]);
    checkWorkflowChecks(checks, source, true);
    if (outcome === 'success') delete row.reason;
    else row.reason = 'Invalid schema';
    assert.throws(() => checkWorkflowChecks(checks, source, true));
    delete row.reason;
    row.evidence = { reportSha256: sha('schemas') };
    assert.throws(() => checkWorkflowChecks(checks, source, true));
  }
});

test('workflow reports cannot lose their mode or substitute event and baseline metadata', () => {
  const result = report();
  assert.ok(accepts(result, false));
  const fields = ['head', 'run', 'attempt', 'requireRelease', 'event', 'baseline', 'rf4'];
  for (const key of fields) {
    const changed = structuredClone(result);
    delete changed[key];
    assert.equal(accepts(changed, false), false, key);
  }
  assert.equal(accepts({ ...result, event: 'unknown' }, false), false);
  assert.equal(accepts({ ...result, extra: true }, false), false);
  for (const key of fields) delete result[key];
  assert.equal(accepts(result, false), false);
  result.checks.find(c => c.id === 'windows').evidence.inputs.run = '1';
  assert.equal(accepts(result, false), false);
});

test('summary publication receives the same step and producer inputs as evaluation', () => {
  const workflow = readFileSync('.github/workflows/v01-ci.yml', 'utf8');
  const inputs = name => {
    const block = workflow.split('      - name: ' + name + '\n')[1].split('\n        run:')[0];
    return Object.fromEntries([...block.matchAll(/^          ([A-Z_0-9]+): (.+)$/gm)].map(([, k, v]) => [k, v]));
  };
  const source = inputs('Evaluate CI and release separately');
  const summary = inputs('Publish summary after evidence upload');
  assert.equal(source.STEP_RESULTS, '${{ toJSON(steps) }}');
  for (const key of ['CORE_OUTCOME', 'BROWSER_OUTCOME', 'BROWSER_SHA256', 'REGRESSION_OUTCOME', 'NETWORK_OUTCOME',
    'NETWORK_SHA256', 'WINDOWS_OUTCOME', 'WINDOWS_SHA256', 'STABILITY_OUTCOME', 'STABILITY_SHA256'])
    assert.ok(source[key]?.includes('needs.'), key);
  for (const [key, value] of Object.entries(source)) assert.equal(summary[key], value, key);
});
