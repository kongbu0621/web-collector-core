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
  const digest = path => sha(readFileSync(path));
  const build = sha('dist'), tests = sha('tests'), packageSha256 = sha('pkg');
  const dependencies = digest('package-lock.json'), linux = digest('browsers.lock.json');
  const windows = digest('browser-locks/win32-x64.json');
  const inputs = { head, run, build, tests, dependencies, packageSha256, node: process.version };
  const linuxInputs = { ...inputs, platform: 'linux-x64' };
  const hashes = { 'package.json': digest('package.json'), 'browsers.lock.json': linux,
    'browser-locks/win32-x64.json': windows };
  const probes = path => {
    const { builds } = JSON.parse(readFileSync(path));
    const probe = build => ({ build, version: builds[build].version, archive: builds[build].archive_sha256,
      launch: true, guard: true });
    return { chromium: probe('chromium-headless'), camoufox: probe('camoufox') };
  };
  const counts = (id, files, tests) => ({ files, tests, pass: tests, suites: 0, topLevel: tests,
    fail: 0, cancelled: 0, skipped: 0, todo: 0, hashes: { tap: sha(id + 'tap'), cases: sha(id + 'cases') } });
  const parts = Array.from({ length: 8 }, (_, i) => ({ index: i + 1, attempt: '2', ...counts(i, 29, 1300) }));
  const index = new Map();
  for (const row of Object.values(anchors)) for (const [file, names] of Object.entries(row.tests))
    index.set(file, [...(index.get(file) ?? []), ...names.map(name => [name, 'test'])]);
  const review = { status: 'PASS' };
  const version = JSON.parse(readFileSync('package.json')).version;
  const pkg = { package: 'web-collector-core-' + version + '.tgz', sha256: packageSha256 };
  const trend = quarter_samples => ({ quarter_samples, first_median: 1, last_median: 1 });
  const data = {
    baseline: { baseline: policy.baseline, head, testsSha256: tests, node: process.version,
      platform: 'linux', arch: 'x64', testFiles: 232, version, sha256: { ...hashes, 'package-lock.json': dependencies } },
    core: { build, testsSha256: tests, trace: link(index), files: 232, tests: 10400, pass: 10400, parts },
    consumer: { ...pkg, review, candidate: { name: 'web-collector-core', version, private: true,
      lock: dependencies, hashes }, checks: 39 },
    browsers: { ...counts('browser', 16, 109), attempt: '1', build, testsSha256: tests, lock: linux,
      consumer: { ...pkg, checks: 44 }, review, probes: probes('browsers.lock.json') },
    windows: { attempt: '2', inputs: { ...inputs, platform: 'win32-x64', lock: windows },
      host: { os: 'Windows_NT', release: '10.0.26100', machine: 'x86_64', runner: 'Windows-X64', cpu: 'AMD64' },
      probes: probes('browser-locks/win32-x64.json'), cases: 18, review },
    network: { inputs: { ...linuxInputs, attempt: '1', browserReport: sha('browsers'), lock: linux },
      pages: { http: 4, browser: 4, stealth: 4 }, samples: 1, packets: 1, processes: 4,
      loopbackObservations: 1, externalObservations: 0, offLoopbackPackets: 0 },
    stability: { attempt: '2', inputs: { ...linuxInputs, browserLock: linux },
      hashes: Object.fromEntries(['observer.ndjson', 'samples.ndjson', 'children.json', 'parallel.json',
        'lifecycle.json', ...Array.from({ length: 17 }, (_, i) => 'round-' + i + '.json')].map(f => [f, sha(f)])),
      report: { structural_checks: 'PASS', rounds: 17, pages: 204, per_backend: 68, elapsed_ms: 7_200_000,
        node_rss: trend(4), window_rss: trend(30), window_processes: trend(30),
        resources: { peak_rss: 1000, peak_processes: 2, peak_cpu_pct: 20, observed_processes: 3,
          type: 'resources', elapsed_s: 7200, samples: 14400, smoke: false, checks_ok: true,
          duration_and_pages_met: true, inputs_unchanged: true, exit_code: 0, surviving: 0, zombies: 0 } },
      samples: { observed_ns: 7_200_000_000_000, peak_fds: 3, root_fds: trend(3600), tree_fds: trend(3600) },
      children: { worker_ns: 7_200_000_000_000, checked_ns: 7_200_000_000_000, empty: true },
      nativeCases: 18, overlap: { peak: 2, sources: 2, pages: 4, retries: 2 } },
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
  const run = (steps, overrides = {}) => {
    writeFileSync(output, '');
    const cmd = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8',
      env: { ...process.env, ...env, CORE_OUTCOME: 'failure', STEP_RESULTS: steps, GITHUB_OUTPUT: output, ...overrides } });
    assert.equal(cmd.status, 1, cmd.stderr);
    return readFileSync(output, 'utf8');
  };
  const dir = join(cwd, 'artifacts/ci');
  const receipt = run('{}');
  const digest = sha(readFileSync(join(dir, 'result.json')));
  assert.equal(receipt, 'sha256=' + digest + '\n');
  const failed = { ...env, REPORT_OUTCOME: 'failure', CORE_OUTCOME: 'failure', STEP_RESULTS: '{}' };
  assert.match(verifiedSummary(dir, { ...failed, REPORT_SHA256: digest }), /CI FAIL · Release FAIL/);
  assert.equal(run('{}', { GITHUB_RUN_ATTEMPT: '0' }), '');
  assert.equal(run('{}', { GITHUB_EVENT_NAME: 'unknown' }), '');
  assert.equal(sha(readFileSync(join(dir, 'result.json'))), digest);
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

test('G12 reconciles all core shard attempts, partitions and counters including partial retries', () => {
  const result = report();
  const core = result.checks.find(c => c.id === 'core').evidence;
  core.parts[0].attempt = '1';
  assert.ok(accepts(result, false));
  for (const alter of [
    c => delete c.parts, c => c.parts.pop(), c => c.parts.reverse(), c => c.parts[0].attempt = '3',
    c => c.parts[1].index = 1, c => c.parts[2].hashes.tap = '', c => c.parts[3].tests++,
    c => c.parts[4].fail++, c => c.parts[5].skipped++, c => c.parts[6].files--,
    c => c.parts[7].topLevel = 0, c => c.files++, c => c.pass = 0, c => c.tests++,
  ]) {
    const copy = structuredClone(result);
    alter(copy.checks.find(c => c.id === 'core').evidence);
    assert.equal(accepts(copy, false), false, String(alter));
  }
});

test('G12 rejects inconsistent platform, lock, network and browser evidence even in diagnostics', t => {
  const dir = temporary(t);
  for (const failure of [false, true]) {
    const result = report();
    const steps = JSON.parse(workflow().STEP_RESULTS);
    if (failure) {
      steps.rules.outcome = 'failure';
      const validators = Object.fromEntries(result.checks.map(c => [c.id, () => c.evidence]));
      Object.assign(result, evaluate(workflowSteps({ ...workflow(), STEP_RESULTS: JSON.stringify(steps) }, false), validators));
    }
    const publish = change => {
      const copy = structuredClone(result);
      change(Object.fromEntries(copy.checks.map(c => [c.id, c.evidence])));
      const bytes = JSON.stringify(copy);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(copy));
      return verifiedSummary(dir, { ...workflow(), STEP_RESULTS: JSON.stringify(steps),
        REPORT_OUTCOME: failure ? 'failure' : 'success', REPORT_SHA256: sha(bytes) });
    };
    assert.ok(publish(() => {}).includes(failure ? 'CI FAIL' : 'CI PASS'));
    for (const change of [
      e => e.baseline.testFiles++, e => e.windows.inputs.run = '41', e => e.network.inputs.node = 'v24.0.0',
      e => e.windows.inputs.platform = 'linux-x64', e => e.windows.inputs.lock = e.browsers.lock,
      e => e.browsers.lock = sha('other'), e => e.network.inputs.lock = sha('other'),
      e => e.windows.host.machine = 'arm64', e => e.windows.cases--, e => e.browsers.pass--,
      e => e.browsers.probes.chromium.guard = false, e => e.network.pages.http--,
      e => e.network.offLoopbackPackets++, e => e.network.externalObservations++, e => e.core.parts.pop(),
      e => e.consumer.candidate.hashes['browsers.lock.json'] = sha('other'),
      e => {
        const foreign = sha('foreign');
        e.consumer.candidate.lock = e.baseline.sha256['package-lock.json'] = foreign;
        e.network.inputs.dependencies = e.windows.inputs.dependencies = foreign;
      },
    ]) assert.throws(() => publish(change), undefined, String(change));
  }
});

test('G12 requires a complete two-hour A29 measurement on the current attempt', () => {
  const source = report(true);
  assert.ok(accepts(source, false, true));
  for (const alter of [
    s => delete s.report, s => s.inputs.browserLock = sha('wrong'), s => s.attempt = '1',
    s => s.report.elapsed_ms--, s => s.report.resources.elapsed_s--, s => s.samples.observed_ns--,
    s => s.report.structural_checks = 'FAIL', s => s.report.resources.smoke = true,
    s => s.report.resources.checks_ok = false, s => s.report.resources.inputs_unchanged = false,
    s => s.report.resources.duration_and_pages_met = false, s => s.report.resources.exit_code++,
    s => s.report.resources.zombies++, s => s.report.resources.surviving++, s => s.children.empty = false,
    s => s.report.per_backend--, s => s.report.rounds--, s => s.report.pages--,
    s => Object.assign(s.report, { rounds: 16, pages: 192, per_backend: 64 }),
    s => s.report.elapsed_ms += 6, s => s.report.resources.samples++,
    s => s.samples.root_fds.last_median += 5, s => s.report.window_processes.last_median += 3,
    s => s.children.worker_ns--, s => s.children.checked_ns--, s => s.report.resources.peak_rss = 0,
    s => s.overlap.peak--, s => s.nativeCases--, s => delete s.hashes['round-0.json'],
  ]) {
    const copy = structuredClone(source);
    alter(copy.checks.find(c => c.id === 'stability').evidence);
    assert.equal(accepts(copy, false, true), false, String(alter));
  }
});
