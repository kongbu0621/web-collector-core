import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha } from './evidence.mjs';
import { checkoutCandidate } from './candidate.mjs';
import { checkSummaryFiles, verifiedSummary } from './publish.mjs';
import { accepts, checkedOutcome, evaluate, renderSummary, verify } from './report.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };
import { complete, link, reviewedCoreSha256 } from './trace.mjs';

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
function report(stability = false, strict = false, receipt = '') {
  const head = env.GITHUB_SHA, run = env.GITHUB_RUN_ID;
  const build = sha('dist'), tests = sha('tests'), dependencies = sha(readFileSync('package-lock.json')), packageSha256 = sha('pkg');
  const inputs = { head, run, build, tests, dependencies, packageSha256 };
  const index = new Map();
  for (const row of Object.values(anchors)) for (const [file, names] of Object.entries(row.tests))
    index.set(file, [...(index.get(file) ?? []), ...names.map(name => [name, 'test'])]);
  const review = { status: 'PASS' };
  const data = {
    baseline: { head, testsSha256: tests, sha256: { 'package-lock.json': dependencies } },
    core: { build, testsSha256: tests, trace: { coreSha256: reviewedCoreSha256, ...link(index) }, files: 1, pass: 1 },
    consumer: { sha256: packageSha256, review, candidate: checkoutCandidate(), checks: 1 },
    browsers: { attempt: '1', build, testsSha256: tests, consumer: { sha256: packageSha256, checks: 1 }, review,
      probes: { chromium: { version: '1' }, camoufox: { version: '2' } }, files: 1, pass: 1 },
    windows: { attempt: '2', inputs: { ...inputs }, host: { release: '10' }, cases: 1, review },
    network: { inputs: { ...inputs, attempt: '1', browserReport: sha('browsers') }, samples: 1, packets: 1 },
    stability: { attempt: '2', inputs: { ...inputs } },
  };
  const steps = Object.fromEntries(evaluate({}, {}, stability).checks.map(({ id }) => [id, { outcome: 'success' }]));
  const validators = Object.fromEntries(Object.keys(steps).map(id => [id, () => ({ reportSha256: sha(id), ...data[id] })]));
  return { head, run, attempt: '2', event: stability ? 'workflow_dispatch' : 'pull_request',
    baseline: policy.baseline, rf4: policy.rf4, requireRelease: strict, ...evaluate(steps, validators, stability, receipt) };
}

// These fixtures have only the report and its Markdown, not the raw CI data.
const summaryOnly = (dir, settings) => checkSummaryFiles(dir, settings).markdown;

test('A07 publication binds the dispatch input and preserves only a sanitized failure', t => {
  const dir = temporary(t);
  function publish(result, token, outcome) {
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /private fixture/);
    writeFileSync(join(dir, 'result.json'), text);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    return summaryOnly(dir, { ...env, REPORT_OUTCOME: outcome, REPORT_SHA256: sha(text),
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
  const publish = changes => summaryOnly(dir, {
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

test('summary rechecks all candidate materials and browser identities against the checkout', () => {
  const source = report();
  assert.ok(accepts(source, false));
  for (const change of [
    c => delete c.hashes['LICENSE'],
    c => c.hashes['docs/v01-matrix.md'] = sha('other'),
    c => c.browsers.pop(),
    c => c.browsers[0].sha256 = c.browsers[1].sha256,
    c => c.browsers[2].version = '0',
    c => c.private = false,
    c => c.version = '0.0.0',
  ]) {
    const result = structuredClone(source);
    change(result.checks.find(row => row.id === 'consumer').evidence.candidate);
    assert.equal(accepts(result, false), false);
  }
});

test('summary rejects coordinated trace edits even when regenerated coverage agrees', () => {
  const original = report();
  assert.ok(accepts(original, false));
  for (const change of [
    (trace, result) => {
      trace.functions.F05.related = trace.functions.F05.related.filter(id => id !== 'A07');
      trace.acceptance.A07.related = ['F06'];
      result.coverage.functions.F05 = 'PASS';
    },
    trace => trace.functions.F01.sha256 = sha('another implementation'),
    trace => trace.acceptance.A29.criterion = '2 pages',
    trace => trace.acceptance.A07.tests = {},
    trace => trace.coreSha256 = sha('different set'),
    trace => delete trace.requirementsSha256,
    trace => trace.matrixSha256 = sha('different table'),
    trace => trace.acceptance.A31 = trace.acceptance.A30,
  ]) {
    const altered = structuredClone(original);
    change(altered.checks.find(c => c.id === 'core').evidence.trace, altered);
    assert.equal(accepts(altered, false), false, String(change));
  }
});

test('a failed job cannot hide a missing trace from a successful core run', () => {
  const original = report();
  const validators = Object.fromEntries(original.checks.map(c => [c.id, () => c.evidence]));
  const steps = Object.fromEntries(original.checks.map(({ id }) =>
    [id, { outcome: id === 'schemas' ? 'failure' : 'success' }]));
  const failure = { ...original, ...evaluate(steps, validators) };
  assert.equal(checkedOutcome(failure, false, false), false);
  delete failure.checks.find(c => c.id === 'core').evidence.trace;
  delete failure.coverage;
  assert.throws(() => checkedOutcome(failure, false, false), /trace/i);
});

test('A30 and F20 cannot claim reproducible evidence without the baseline, rule tests and final checkout', () => {
  const original = report();
  const validators = Object.fromEntries(original.checks.map(c => [c.id, () => c.evidence]));
  const diagnostic = outcomes => {
    const steps = Object.fromEntries(original.checks.map(({ id }) => [id, { outcome: outcomes[id] ?? 'success' }]));
    const result = { ...original, ...evaluate(steps, validators) };
    assert.equal(checkedOutcome(result, false, false), false);
    return result;
  };
  for (const id of ['baseline', 'rules', 'inputs']) {
    for (const [outcome, expected] of [['failure', 'FAIL'], ['cancelled', 'BLOCKED'], ['skipped', 'NOT_RUN']]) {
      const result = diagnostic({ [id]: outcome });
      const { acceptance, functions } = result.coverage;
      // A completed network audit with an unverified checkout is BLOCKED.
      const overall = id === 'inputs' && outcome === 'skipped' ? 'BLOCKED' : expected;
      assert.equal(acceptance.A30, expected, id + ' ' + outcome);
      assert.equal(functions.F20, overall);
      assert.equal(acceptance.A28, id === 'inputs' ? overall : 'PASS');
      assert.equal(acceptance.A03, 'PASS');
      const markdown = renderSummary(result);
      assert.ok(markdown.includes('A30 ' + expected) && markdown.includes('F20 ' + overall));
      acceptance.A30 = functions.F20 = 'PASS';
      assert.throws(() => checkedOutcome(result, false, false));
    }
  }
  assert.equal(diagnostic({ baseline: 'skipped', rules: 'cancelled' }).coverage.acceptance.A30, 'BLOCKED');
  assert.equal(diagnostic({ baseline: 'failure', inputs: 'cancelled' }).coverage.functions.F20, 'FAIL');
  assert.equal(diagnostic({ readonly: 'failure' }).coverage.functions.F20, 'PASS');
});

test('A28 coverage, release and summary agree when the checkout or audit is incomplete', () => {
  const original = report();
  const validators = Object.fromEntries(original.checks.map(c => [c.id, () => c.evidence]));
  for (const [outcomes, expected] of [
    [{}, 'PASS'], [{ inputs: 'failure' }, 'FAIL'], [{ inputs: 'skipped' }, 'BLOCKED'],
    [{ inputs: 'cancelled' }, 'BLOCKED'], [{ core: 'failure' }, 'FAIL'],
    [{ network: 'skipped', browsers: 'failure' }, 'NOT_RUN'],
    [{ network: 'cancelled', consumer: 'failure' }, 'BLOCKED'],
  ]) {
    const steps = Object.fromEntries(original.checks.map(({ id }) => [id, { outcome: outcomes[id] ?? 'success' }]));
    const r = evaluate(steps, validators);
    assert.equal(r.releaseChecks.find(c => c.id.startsWith('A28 ')).status, expected);
    if (outcomes.core) assert.equal(r.coverage, undefined);
    else assert.equal(r.coverage.acceptance.A28, expected);
    assert.equal(renderSummary(r).includes('A28 verified'), expected === 'PASS');
  }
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
    return summaryOnly(dir, { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', INCLUDE_STABILITY: 'true',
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

test('CI PASS cannot be published from only the report and Markdown in any mode', t => {
  const dir = temporary(t);
  for (const [stability, strict] of [[false, false], [true, false], [true, true]]) {
    const result = report(stability, strict);
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const settings = { ...env, GITHUB_EVENT_NAME: result.event, INCLUDE_STABILITY: String(stability),
      REQUIRE_RELEASE: String(strict), REPORT_OUTCOME: strict ? 'failure' : 'success', REPORT_SHA256: sha(bytes) };
    assert.match(summaryOnly(dir, settings), /CI PASS · Release BLOCKED/);
    assert.throws(() => verifiedSummary(dir, settings), /Missing archive files/);
  }
});

test('diagnostics reject stale evidence on failed, cancelled and skipped steps', t => {
  const dir = temporary(t);
  const original = report();
  const validators = Object.fromEntries(original.checks.map(c => [c.id, () => c.evidence]));
  for (const id of ['consumer', 'windows', 'browsers', 'network', 'inputs']) {
    for (const state of ['failure', 'cancelled', 'skipped']) {
      const steps = Object.fromEntries(original.checks.map(c => [c.id, { outcome: c.id === id ? state : 'success' }]));
      const result = { ...original, ...evaluate(steps, validators) };
      const publish = (check = verifiedSummary) => {
        const bytes = JSON.stringify(result);
        writeFileSync(join(dir, 'result.json'), bytes);
        writeFileSync(join(dir, 'summary.md'), renderSummary(result));
        return check(dir, { ...env, REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
      };
      const markdown = renderSummary(result);
      assert.ok(publish(summaryOnly).startsWith(markdown));
      assert.throws(publish, /Cannot reproduce rules evidence/);
      result.checks.find(c => c.id === id).evidence = validators[id]() ?? {};
      assert.equal(renderSummary(result), markdown);
      assert.throws(publish, /Unexpected step evidence/);
    }
  }
});

function partialReport(dir, outcome, inputs = 'skipped') {
  const hashes = Object.fromEntries(readdirSync('schemas').map(name => {
    const path = 'schemas/' + name;
    return [path, sha(readFileSync(path))];
  }));
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify({ sha256: hashes }));
  const text = 'Schemas verified: ' + policy.schemas;
  writeFileSync(join(dir, 'schemas.txt'), text);
  const { head, run, attempt, event, baseline, rf4, requireRelease } = report();
  const steps = { schemas: { outcome: 'success', outputs: { sha256: sha(text) } },
    core: { outcome }, inputs: { outcome: inputs } };
  const result = { head, run, attempt, event, baseline, rf4, requireRelease,
    ...evaluate(steps, verify(dir, head, run, attempt)) };
  const evidence = result.checks.find(c => c.id === 'schemas').evidence;
  assert.equal(evidence.schemas, policy.schemas);
  return (change = () => {}) => {
    const copy = structuredClone(result);
    change(copy.checks.find(c => c.id === 'schemas').evidence);
    const bytes = JSON.stringify(copy);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(copy));
    return verifiedSummary(dir, { ...env, REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(bytes) });
  };
}

test('diagnostics recheck surviving passes without requiring failed or skipped outputs', t => {
  for (const outcome of ['failure', 'cancelled', 'skipped']) {
    const dir = temporary(t);
    const publish = partialReport(dir, outcome);
    const error = /Cannot reproduce schemas evidence/;
    assert.match(publish(), outcome === 'failure' ? /CI FAIL/ : /CI BLOCKED/);
    assert.throws(() => publish(e => e.schemas++), error);
    assert.throws(() => publish(e => e.reportSha256 = sha('other')), error);
    const file = join(dir, 'schemas.txt');
    writeFileSync(file, 'other');
    assert.throws(publish, error);
    rmSync(file);
    assert.throws(publish, error);
  }
});

test('diagnostics reject linked evidence and changes during publication', t => {
  const dir = temporary(t);
  const publish = partialReport(dir, 'failure');
  const file = join(dir, 'schemas.txt');
  const saved = join(temporary(t), 'saved');
  renameSync(file, saved);
  symlinkSync(saved, file);
  assert.throws(publish, /Expected regular archive file/);
  rmSync(file);
  renameSync(saved, file);
  const settings = { ...env, REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(readFileSync(join(dir, 'result.json'))),
    get ARCHIVE_OUTCOME() {
      writeFileSync(join(dir, 'late-output'), 'late');
      return 'success';
    } };
  assert.throws(() => verifiedSummary(dir, settings), /changed during publication/);
});

test('diagnostics independently verify the checkout only when inputs passed', t => {
  const dir = temporary(t);
  assert.match(partialReport(dir, 'failure', 'failure')(), /CI FAIL/);
  assert.throws(partialReport(dir, 'failure', 'success'), /Checkout changed/);
});

test('a failed run still requires evidence for successful validators and permits only failure reasons', () => {
  const original = report();
  const validators = Object.fromEntries(original.checks.map(c => [c.id, () => c.evidence]));
  validators.schemas = () => { throw new Error('schema mismatch'); };
  const steps = Object.fromEntries(original.checks.map(c => [c.id, { outcome: 'success' }]));
  const result = { ...original, ...evaluate(steps, validators) };
  const check = () => checkedOutcome(result, false, false);
  const failed = result.checks.find(c => c.id === 'schemas');
  assert.equal(failed.reason, 'Invalid schemas evidence');
  assert.equal(check(), false);
  failed.reason = 'schema mismatch';
  assert.throws(check, /Unexpected failure evidence/);
  failed.reason = 'Invalid schemas evidence';
  failed.evidence = {};
  assert.throws(check, /Unexpected failure evidence/);
  delete failed.evidence;
  const success = result.checks.find(c => c.id === 'rules');
  success.reason = 'contradiction';
  assert.throws(check, /Unexpected success fields/);
  delete success.reason;
  delete success.evidence;
  assert.throws(check, /Missing evidence/);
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

test('Report and replay commands keep invalid input out of public diagnostics', t => {
  const cwd = temporary(t);
  const dir = join(cwd, 'artifacts/ci');
  mkdirSync(dir, { recursive: true });
  const marker = 'private-test-input';
  const invalid = '{"' + marker + '":}';
  const output = join(cwd, 'output');
  const run = (script, steps, args = []) => {
    writeFileSync(output, '');
    const cmd = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, ...env, STEP_RESULTS: steps, GITHUB_OUTPUT: output },
    });
    assert.equal(cmd.status, 1);
    assert.ok(cmd.stderr && !(cmd.stdout + cmd.stderr).includes(marker));
    return readFileSync(output, 'utf8');
  };
  assert.equal(run('./report.mjs', invalid), '');
  assert.equal(run('./replay.mjs', '{}',
    [marker, env.GITHUB_SHA, '42', '2', env.GITHUB_EVENT_NAME, 'ci', sha(invalid)]), '');
  writeFileSync(join(dir, 'dependencies.json'), invalid);
  const digest = run('./report.mjs', JSON.stringify({ inventory: { outcome: 'success', outputs: { sha256: sha(invalid) } } }));
  const bytes = readFileSync(join(dir, 'result.json'), 'utf8');
  assert.equal(digest, 'sha256=' + sha(bytes) + '\n');
  assert.ok(!bytes.includes(marker) && !readFileSync(join(dir, 'summary.md'), 'utf8').includes(marker));
  assert.deepEqual(JSON.parse(bytes).checks.find(c => c.id === 'inventory'),
    { id: 'inventory', status: 'FAIL', reason: 'Invalid inventory evidence' });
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
  const result = JSON.parse(readFileSync(join(dir, 'result.json')));
  for (const [change, overrides] of [
    [{ unexpected: true }, {}], [{ attempt: '01' }, { GITHUB_RUN_ATTEMPT: '01' }],
    [{ event: 'other' }, { GITHUB_EVENT_NAME: 'other' }],
  ]) {
    const bytes = JSON.stringify({ ...result, ...change });
    writeFileSync(join(dir, 'result.json'), bytes);
    assert.throws(() => verifiedSummary(dir, { ...failed, ...overrides, REPORT_SHA256: sha(bytes) }));
  }
  assert.equal(run('{'), '');
  assert.throws(() => verifiedSummary(dir, failed), /report output/);
});
