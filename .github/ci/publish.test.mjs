import { readResult } from './replay.mjs';
import { reportContext } from './workflow-receipt.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { partition, sha } from './evidence.mjs';
import { checkoutCandidate } from './candidate.mjs';
import { buildDigest, coreFiles, testsDigest } from './core.mjs';
import { fixture } from './network-fixture.mjs';
import { checkPublication, verifiedSummary } from './publish.mjs';
import { accepts, checkWorkflowChecks, workflowSteps, windowsOutcome, browserOutcomes, checkedOutcome, evaluate, renderSummary, reviewConsumer, verify } from './report.mjs';
import { changeMinimatch, installation } from './consumer-fixture.mjs';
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
function baselineFixture() {
  const files = ['package.json', 'package-lock.json', 'browsers.lock.json', ...readdirSync('schemas').map(f => 'schemas/' + f)];
  return { baseline: policy.baseline, head: env.GITHUB_SHA, testsSha256: tests, node: process.version,
    tree: '1'.repeat(40), checkedAt: new Date(0).toISOString(), python: 'Python 3.11.0', npm: '11.21.3', changedTests: [],
    platform: 'linux', arch: 'x64', testFiles: coreFiles().length, version: JSON.parse(readFileSync('package.json')).version,
    sha256: Object.fromEntries(files.map(path => [path, sha(readFileSync(path))])) };
}
const readonlyFixture = {
  test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
  events: 0, network: 0, existing_file_unchanged: true,
  initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
  sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
  journal_unchanged: true, restored: { status: 'success', network: 1 },
};
const stepDigests = new Map([
  ['baseline', sha(JSON.stringify(baselineFixture(), null, 2) + '\n')],
  ['schemas', sha('Schemas verified: ' + policy.schemas + '\n')],
  ['readonly', sha(JSON.stringify(readonlyFixture) + '\n')],
]);
const stepDigest = id => stepDigests.get(id) ?? sha(id);

function workflow(outcomes = {}) {
  const steps = Object.fromEntries(evaluate({}, {}, true).checks.filter(c => c.id !== 'network')
    .map(({ id }) => [id, { outcome: outcomes[id] ?? 'success', outputs: { sha256: stepDigest(id) } }]));
  return { ...env, STEP_RESULTS: JSON.stringify(steps), CORE_OUTCOME: outcomes.core === 'skipped' ? 'skipped' : 'success',
    WINDOWS_OUTCOME: outcomes.windows === 'skipped' ? 'skipped' : 'success', WINDOWS_SHA256: sha('windows'),
    BROWSER_OUTCOME: 'success', REGRESSION_OUTCOME: outcomes.browsers ?? 'success', BROWSER_SHA256: sha(browserBytes),
    NETWORK_OUTCOME: outcomes.network ?? 'success', NETWORK_SHA256: sha(networkBytes),
    STABILITY_OUTCOME: outcomes.stability === 'skipped' ? 'skipped' : 'success', STABILITY_SHA256: sha('stability') };
}
function uploaded(input) {
  const before = JSON.parse(input.STEP_RESULTS);
  for (const step of Object.values(before)) {
    step.conclusion ??= step.outcome;
    step.outputs ??= {};
  }
  before.checkout.outputs.commit ??= input.GITHUB_SHA;
  const source = { ...input, STEP_RESULTS: JSON.stringify(before) };
  const context = reportContext(source, input.REPORT_SHA256);
  const digest = sha('archive');
  return { ...input, ARCHIVE_DIGEST: digest, STEP_RESULTS: JSON.stringify({
    ...before,
    report: { outcome: input.REPORT_OUTCOME, conclusion: input.REPORT_OUTCOME,
      outputs: { sha256: input.REPORT_SHA256, context } },
    archive: { outcome: 'success', conclusion: 'success', outputs: {
      'artifact-id': input.ARCHIVE_ID, 'artifact-url': input.ARCHIVE_URL, 'artifact-digest': digest } },
  }) };
}

function publishReport(dir, input) {
  return verifiedSummary(dir, uploaded(input));
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'report-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'browsers'));
  writeFileSync(join(dir, 'browsers/browsers.json'), browserBytes);
  writeFileSync(join(dir, 'browsers/network.json'), networkBytes);
  return dir;
}

const notices = 'docs/evidence/v01-consumer-notices.json';
const bytes = readFileSync(notices);
const catalog = JSON.parse(bytes);
const projectLock = JSON.parse(readFileSync('package-lock.json'));
function review(platform, drift = false) {
  const deps = installation(platform, drift ? changeMinimatch : undefined);
  const { sourceOnly, differences, omitted } = deps;
  const source = JSON.parse(readFileSync('docs/evidence/v01-npm-notices.json')).packages;
  const pins = { ...source, ...catalog.packages };
  const noticeFiles = Object.entries(pins).filter(([path])=>!sourceOnly.includes(path) && !omitted.includes(path))
    .reduce((n, [,rows]) => n + rows.length, 0);
  return { status: drift ? 'BLOCKED' : 'PASS', platform, checkedAgainst: sha(bytes), tree: deps.sha256, noticeFiles,
    installed: deps.installed, differences: differences.length, ...(drift ? { delta: { sourceOnly, differences, omitted } } : {}) };
}

// Synthetic step outputs with raw A28 evidence, no release pass.
function report(stability = false, strict = false, receipt = '', outcomes = {}, change = () => {}) {
  const head = env.GITHUB_SHA, run = env.GITHUB_RUN_ID;
  const digest = path => sha(readFileSync(path));
  const dependencies = digest('package-lock.json'), linux = digest('browsers.lock.json');
  const windows = digest('browser-locks/win32-x64.json');
  const inputs = { head, run, build, tests, dependencies, packageSha256, node: process.version };
  const linuxInputs = { ...inputs, platform: 'linux-x64' };
  const probes = path => {
    const { builds } = JSON.parse(readFileSync(path));
    const probe = build => ({ build, version: builds[build].version, archive: builds[build].archive_sha256,
      launch: true, guard: true });
    return { chromium: probe('chromium-headless'), camoufox: probe('camoufox') };
  };
  const counts = (id, files, tests) => ({ files, tests, pass: tests, suites: 0, topLevel: tests,
    fail: 0, cancelled: 0, skipped: 0, todo: 0, hashes: { tap: sha(id + 'tap'), cases: sha(id + 'cases') } });
  const files = coreFiles();
  const parts = policy.reviewedCoreParts.map(({ tests, suites, topLevel, cases }, i) => ({
    index: i + 1, attempt: '2', ...counts(i, partition(files, i + 1).length, tests),
    suites, topLevel, hashes: { tap: sha(i + 'tap'), cases },
  }));
  const total = parts.reduce((n, part) => n + part.tests, 0);
  const index = new Map();
  for (const row of Object.values(anchors)) for (const [file, names] of Object.entries(row.tests))
    index.set(file, [...(index.get(file) ?? []), ...names.map(name => [name, 'test'])]);
  const dependencyDifferences = catalog.differences.length;
  const directDependencies = Object.keys(projectLock.packages[""].dependencies).length;

  const version = JSON.parse(readFileSync('package.json')).version;
  const pkg = { package: 'web-collector-core-' + version + '.tgz', sha256: packageSha256 };
  const launchers = { cmd: 18, powershell: 18, sh: 18 };
  const trend = quarter_samples => ({ quarter_samples, first_median: 1, last_median: 1 });
  const data = {
    rules: { tests: policy.rules.length, topLevel: policy.rules.length, pass: policy.rules.length,
      suites: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
    schemas: { schemas: policy.schemas },
    inventory: { installed: 130, redistribution_clearance: 'NOT_ASSESSED' },
    architecture: { checks: policy.architecture.length },
    compatibility: { checks: policy.compatibility.length },
    baseline: baselineFixture(),
    core: { build, testsSha256: tests, trace: { coreSha256: reviewedCoreSha256, ...link(index) }, files: files.length, tests: total, pass: total, parts },
    consumer: { ...pkg, inspectedRuns: 18, review: review('linux-x64'), directDependencies, dependencyDifferences, candidate: checkoutCandidate(), checks: policy.consumer.length, integrity: 'sha512-' + createHash('sha512').update('pkg').digest('base64') },
    browsers: { ...counts('browser', 16, 109), attempt: '1', build, testsSha256: tests, lock: linux,
      reportSha256: sha(browserBytes), consumer: { ...pkg, inspectedRuns: 22, checks: policy.consumer.length + policy.browserConsumer.length, directDependencies, dependencyDifferences }, review: review('linux-x64'), probes: probes('browsers.lock.json') },
    windows: { attempt: '2', inputs: { ...inputs, platform: 'win32-x64', lock: windows,
        native: Object.fromEntries(['better-sqlite3', 'impit-win32-x64-msvc', '@crawlee/fs-storage-native-win32-x64-msvc']
          .map(name => [name, projectLock.packages['node_modules/' + name].version])) },
      host: { os: 'Windows_NT', release: '10.0.26100', machine: 'x86_64', runner: 'Windows-X64', cpu: 'AMD64',
        python: 'Python 3.11.9', npm: '11.21.3', sqlite: '3.54.1' },
      timeouts: { http: 1799, browser: 14999, stealth: 44999 },
      inspected: { initial: launchers, reinstalled: { ...launchers } },
      probes: probes('browser-locks/win32-x64.json'), cases: 18, directDependencies, review: review('win32-x64') },
    network: { inputs: { ...networkInputs }, reportSha256: sha(networkBytes), pages: { http: 4, browser: 4, stealth: 4 },
      samples: 2, packets: 40, processes: 5, loopbackObservations: 10, externalObservations: 0, offLoopbackPackets: 0 },
    stability: { attempt: '2', inputs: { ...linuxInputs, browserLock: linux },
      hashes: Object.fromEntries(['observer.ndjson', 'samples.ndjson', 'children.json', 'parallel.json',
        'lifecycle.json', ...Array.from({ length: 17 }, (_, i) => 'round-' + i + '.json')].map(f => [f, sha(f)])),
      report: { structural_checks: 'PASS', rounds: 17, pages: 204, per_backend: 68, elapsed_ms: 7_200_000,
        limits: 'Review trends and provenance separately. Input and consistency checks do not attest to a host or prove no leaks.',
        node_rss: trend(4), window_rss: trend(30), window_processes: trend(30),
        resources: { peak_rss: 1000, peak_processes: 2, peak_cpu_pct: 20, observed_processes: 3,
          type: 'resources', elapsed_s: 7200, samples: 14400, smoke: false, checks_ok: true,
          duration_and_pages_met: true, inputs_unchanged: true, exit_code: 0, surviving: 0, zombies: 0 } },
      samples: { observed_ns: 7_200_000_000_001, peak_fds: 3, root_fds: trend(3600), tree_fds: trend(3600) },
      children: { reaped: 2, exits: { 0: 2 }, worker_ns: 7_270_000_000_000, checked_ns: 7_270_000_000_000, empty: true },
      nativeCases: 18, overlap: { peak: 2, sources: 2, pages: 4, retries: 2 } },
  };
  change(data);
  const steps = Object.fromEntries(evaluate({}, {}, stability).checks.map(({ id }) => [id, { outcome: outcomes[id] ?? 'success' }]));
  const validators = Object.fromEntries(Object.keys(steps).map(id =>
    [id, () => id === 'core' ? data.core : { reportSha256: stepDigest(id), ...data[id] }]));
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
  const source = { ...workflow(), ...job };
  return checkPublication(dir, source.ARCHIVE_DIGEST ? source : uploaded(source), { ...validators, ...overrides }, recheck);
}

test('A30 rechecks each reviewed platform tree and its counts before publishing a new digest', t => {
  const dir = temporary(t);
  const jobs = ['consumer', 'browsers', 'windows'];
  const changes = [
    e => e.consumer.review.tree = e.browsers.review.tree = sha('old Linux tree'),
    e => e.windows.review.tree = e.consumer.review.tree,
    e => e.consumer.dependencyDifferences++,
    e => e.browsers.consumer.dependencyDifferences--,
    e => delete e.consumer.candidate.hashes[notices],
    e => {
      for (const id of jobs) e[id].review.checkedAgainst = sha('old catalog');
      e.consumer.candidate.hashes[notices] = sha('old catalog');
    },
  ];
  for (const id of jobs) changes.push(
    e => e[id].review.tree = sha('previous tree'),
    e => e[id].review.installed++,
    e => e[id].review.differences--,
    e => e[id].review.platform = 'linux-arm64',
    e => delete e[id].review.checkedAgainst,
    e => e[id].review = { status: 'PASS' },
  );
  for (const change of changes) {
    const result = report(false, false, '', {}, change);
    const text = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), text);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    assert.throws(() => publishFixture(dir, { ...env, REPORT_OUTCOME: 'success', REPORT_SHA256: sha(text) }));
    assert.throws(() => checkedOutcome(report(true, true, '', {}, change), true, true));
  }
});

test('A30 requires consistent identities for unreviewed archives shared by independent jobs', () => {
  for (const id of ['browsers', 'windows']) {
    const result = report(false, false, '', {}, e => {
      e.consumer.review = review('linux-x64', true);
      const platform = e[id].review.platform;
      const deps = installation(platform, rows => {
        changeMinimatch(rows);
        rows.find(r => r.path === 'node_modules/minimatch').version = '11.0.30';
      });
      const {sourceOnly, differences, omitted} = deps;
      e[id].review = { ...review(platform, true), tree: deps.sha256, delta: {sourceOnly, differences, omitted} };
    });
    assert.throws(() => checkedOutcome(result, false, false), /Conflicting archive identity/);
  }
});

test('A30 requires identical omissions for the same resolution on the same platform', () => {
  // A new minimatch can introduce two platform-specific optional packages.
  // Swapping the installed package preserves both the file and package counts.
  function install(platform, selected, revision = 0) {
    const files = { ...JSON.parse(readFileSync('docs/evidence/v01-npm-notices.json')).packages, ...catalog.packages };
    const deps = installation(platform, rows => {
      changeMinimatch(rows);
      for (const i of [0, 1]) {
        const path = 'node_modules/optional-' + i;
        const integrity = 'sha512-' + Buffer.alloc(64, 50 + 2 * revision + i).toString('base64');
        rows.push({ path, version: '1.0.' + revision, license: 'MIT', integrity, installed: i === selected });
        files[path] = [];
      }
    });
    for (const path of [...deps.sourceOnly, ...deps.omitted]) delete files[path];
    return reviewConsumer(deps, platform, { platform, packages: files });
  }
  const result = (a, b, revision) => report(false, false, '', {}, e => {
    e.consumer.review = install('linux-x64', a);
    e.browsers.review = install('linux-x64', b, revision);
    e.windows.review = install('win32-x64', 1 - a);
    e.consumer.dependencyDifferences = e.consumer.review.differences;
    e.browsers.consumer.dependencyDifferences = e.browsers.review.differences;
  });
  for (const a of [0, 1]) {
    for (const valid of [result(a, a), result(a, 1 - a, 1)]) {
      assert.equal(valid.coverage.acceptance.A30, 'BLOCKED');
      assert.equal(checkedOutcome(valid, false, false), true);
    }
    assert.throws(() => checkedOutcome(result(a, 1 - a), false, false), /omiss/i);
  }
});

test('A30 preserves unreviewed resolutions as BLOCKED and rejects contradictory diagnostics', () => {
  const jobs = ['consumer', 'browsers', 'windows'];
  for (const strict of [false, true]) for (let mask = 0; mask < 8; mask++) {
    const result = report(strict, strict, '', {}, e => jobs.forEach((id, i) => {
      if (mask & (1 << i)) e[id].review = review(e[id].review.platform, true);
    }));
    assert.equal(result.ci, 'PASS');
    assert.equal(result.coverage.acceptance.A30, mask ? 'BLOCKED' : 'PASS');
    assert.equal(checkedOutcome(result, strict, strict), !strict); // fixture lacks A07
  }
  for (const delta of [
    { status: 'BLOCKED' }, { status: 'UNKNOWN' }, { status: 'BLOCKED', tree: '' },
    { status: 'BLOCKED', tree: sha('other'), installed: 1.5 },
    { status: 'BLOCKED', tree: sha('other'), differences: -1 },
    { status: 'BLOCKED', tree: sha('other'), checkedAgainst: sha('other catalog') },
  ]) assert.throws(() => checkedOutcome(report(false, false, '', {}, e => Object.assign(e.windows.review, delta)), false, false));
  assert.throws(() => checkedOutcome(report(false, false, '', {}, e => {
    for (const id of jobs.slice(0, 2)) e[id].review = review('linux-x64', true);
    e.browsers.review.installed++;
  }), false, false));
});

test('A30 checks direct dependency counts even for a blocked installation', () => {
  for (const id of ['consumer', 'browsers', 'windows']) for (const drift of [false, true]) {
    for (const value of [undefined, 0, 13, '12', 1.5]) {
      const result = report(false, false, '', {}, e => {
        if (drift) e[id].review = review(e[id].review.platform, true);
        (id === 'browsers' ? e.browsers.consumer : e[id]).directDependencies = value;
      });
      assert.throws(() => checkedOutcome(result, false, false), /direct dependencies/);
    }
  }
});

test('A30 recomputes known notice totals even for blocked installations', () => {
  for (const id of ['consumer', 'browsers', 'windows']) {
    const drift = report(false, false, '', {}, e => {
      const r = e[id].review = review(e[id].review.platform, true);
      // A newly resolved minimatch may have no separate licence file.
      r.noticeFiles -= catalog.packages['node_modules/minimatch'].length;
    });
    assert.equal(drift.coverage.acceptance.A30, 'BLOCKED');
    assert.equal(checkedOutcome(drift, false, false), true);
    assert.equal(accepts(altered(drift, e => e[id].review.noticeFiles++), false), true);
    assert.throws(() => checkedOutcome(altered(drift, e => e[id].review.noticeFiles--), false, false), /notice count/);

    // An omitted unknown archive contributes no files. All installed
    // copies are known, so even a blocked tree has an exact total.
    for (const duplicate of [false, true]) {
      const relocated = report(false, false, '', {}, e => {
        const r = e[id].review;
        const path = 'node_modules/@isaacs/nonrecursive-glob-match';
        const deps = installation(r.platform, rows => {
          const child = rows.find(row => row.path === path);
          if (duplicate) rows.push({ ...child });
          child.path = 'node_modules/minimatch/' + path;
          rows.push({ ...child, path: 'node_modules/extra', installed: false,
            integrity: 'sha512-' + Buffer.alloc(64, 37).toString('base64') });
        });
        const { sourceOnly, differences, omitted } = deps;
        Object.assign(r, { status: 'BLOCKED', tree: deps.sha256, installed: deps.installed,
          differences: differences.length, delta: { sourceOnly, differences, omitted } });
        if (duplicate) r.noticeFiles += catalog.packages[path].length;
        if (id !== 'windows') (id === 'browsers' ? e[id].consumer : e[id]).dependencyDifferences = differences.length;
      });
      assert.equal(relocated.coverage.acceptance.A30, 'BLOCKED');
      assert.equal(checkedOutcome(relocated, false, false), true);
      for (const n of [-1, 1]) {
        const bad = altered(relocated, e => e[id].review.noticeFiles += n);
        assert.throws(() => checkedOutcome(bad, false, false), /notice count/);
      }
    }
  }
});

test('A30 reconciles notice counts for the same unreviewed archive across jobs and copies', () => {
  const result = report(false, false, '', {}, e => {
    for (const id of ['consumer', 'browsers', 'windows']) e[id].review = review(e[id].review.platform, true);
    const r = e.browsers.review;
    const deps = installation(r.platform, rows => {
      changeMinimatch(rows);
      const item = rows.find(row => row.path === 'node_modules/minimatch');
      rows.push({ ...item, path: 'node_modules/cheerio/' + item.path });
    });
    const { sourceOnly, differences, omitted } = deps;
    Object.assign(r, { tree: deps.sha256, installed: deps.installed, noticeFiles: r.noticeFiles + 1,
      differences: differences.length, delta: { sourceOnly, differences, omitted } });
    e.browsers.consumer.dependencyDifferences = differences.length;
  });
  assert.equal(result.coverage.acceptance.A30, 'BLOCKED');
  assert.equal(checkedOutcome(result, false, false), true);
  for (const [id, extra] of [['windows', 1], ['browsers', -1], ['browsers', 2]]) {
    const bad = altered(result, e => e[id].review.noticeFiles += extra);
    assert.throws(() => checkedOutcome(bad, false, false), /notice count/);
  }
});

test('A30 reconciles overlapping unreviewed archives even when notice totals agree', () => {
  const paths = ['node_modules/minimatch', 'node_modules/lru-cache'];
  const pins = paths.map((_, i) => 'sha512-' + Buffer.alloc(64, 41 + i).toString('base64'));
  function install(platform, indexes, duplicate = false) {
    const packages = { ...JSON.parse(readFileSync('docs/evidence/v01-npm-notices.json')).packages, ...catalog.packages };
    const deps = installation(platform, rows => {
      for (const i of indexes) {
        const item = rows.find(row => row.path === paths[i]);
        item.integrity = pins[i];
        packages[item.path] = i === 0 ? [] : ['LICENSE', 'NOTICE'].map(name => ({ name, sha256: sha(name) }));
        if (duplicate && i === 1) {
          const path = 'node_modules/cheerio/' + item.path;
          rows.push({ ...item, path });
          packages[path] = packages[item.path];
        }
      }
    });
    for (const path of [...deps.sourceOnly, ...deps.omitted]) delete packages[path];
    return reviewConsumer(deps, platform, { platform, packages });
  }
  for (const duplicate of [false, true]) {
    const result = report(false, false, '', {}, e => {
      e.consumer.review = install('linux-x64', [0]);
      e.browsers.review = install('linux-x64', [0, 1], duplicate);
      e.browsers.consumer.dependencyDifferences = e.browsers.review.differences;
      e.windows.review = install('win32-x64', [1]);
    });
    assert.equal(result.coverage.acceptance.A30, 'BLOCKED');
    assert.equal(checkedOutcome(result, false, false), true);
    // Neither the known totals nor the combined count can distinguish
    // [0, 2] from [1, 1] (or [2, 1] with two copies of the second package).
    for (const change of [
      e => e.consumer.review.noticeFiles++, e => e.windows.review.noticeFiles--,
      e => e.browsers.review.noticeFiles++,
      e => delete e.browsers.review.unreviewedNoticeCounts,
      e => e.browsers.review.unreviewedNoticeCounts[pins[0]] = '0',
      e => e.browsers.review.unreviewedNoticeCounts[sha('foreign')] = 1,
      e => e.browsers.review.unreviewedNoticeCounts = { [pins[0]]: duplicate ? 2 : 1, [pins[1]]: 1 },
    ]) assert.throws(() => checkedOutcome(altered(result, change), false, false), /consumer notice count|consumer review/);
  }
});

test('A30 replays blocked deltas and rejects missing, redundant or contradictory rows', () => {
  for (const change of [
    r => delete r.delta, r => r.delta.omitted.reverse(), r => r.delta.sourceOnly.push('missing'),
    r => r.delta.differences.push(r.delta.differences[0]), r => r.delta.differences[0].sourceVersion = 'wrong',
    r => r.delta.differences[0].extra = true, r => r.delta.extra = true,
    r => r.tree = sha('different'), r => r.installed++, r => r.differences++,
    r => r.status = 'PASS', r => Object.assign(r, review('win32-x64', true), { platform: 'linux-x64' }),
  ]) {
    const result = report(false, false, '', {}, e => {
      const r = e.consumer.review = review('linux-x64', true);
      change(r);
      e.consumer.dependencyDifferences = r.differences;
    });
    assert.throws(() => checkedOutcome(result, false, false), undefined, String(change));
  }
});

test('A07 publication binds the dispatch input and preserves only a sanitized failure', t => {
  const dir = temporary(t);
  function publish(result, token, outcome, displayToken = token) {
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /private fixture/);
    writeFileSync(join(dir, 'result.json'), text);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const job = uploaded({ ...workflow(), REPORT_OUTCOME: outcome, REPORT_SHA256: sha(text),
      GITHUB_EVENT_NAME: 'workflow_dispatch', INCLUDE_STABILITY: 'true', A07_RECEIPT: token });
    assert.doesNotMatch(job.STEP_RESULTS, /private fixture/);
    return publishFixture(dir, { ...job, A07_RECEIPT: displayToken });
  }
  const input = 'private fixture';
  const missing = report(true);
  assert.match(publish(missing, '', 'success'), /Release BLOCKED/);
  assert.match(publish(missing, undefined, 'success', ''), /Release BLOCKED/);
  assert.throws(() => publish(missing, input, 'success'), /A07 workflow input/);
  const invalid = report(true, false, input);
  assert.equal(invalid.ci, 'PASS');
  assert.equal(invalid.release, 'FAIL');
  assert.equal(accepts(invalid, false, true), false);
  assert.doesNotMatch(publish(invalid, input, 'failure'), /private fixture/);
  // Both values become the same public failure marker. Bind the original
  // dispatch input across the upload without putting it in the diagnostics.
  assert.throws(() => publish(invalid, input, 'failure', input + ' changed'), /Workflow inputs changed/);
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
    assert.equal(renderSummary({ ...original, ...r }).includes('A28 verified'), expected === 'PASS');
  }
});

test('summary verification rejects changes to either file before returning the workflow summary', t => {
  const dir = temporary(t), data = report();
  const json = JSON.stringify(data), markdown = renderSummary(data);
  const publish = () => publishFixture(dir, { ...env, REPORT_OUTCOME: 'success', REPORT_SHA256: sha(json) });
  const read = fs.readFileSync;
  let change;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(fs, 'readFileSync', (...args) => {
    const bytes = read(...args);
    if (change && bytes.toString() === markdown) {
      fs.truncateSync(join(dir, change));
      change = undefined;
    }
    return bytes;
  });
  syncBuiltinESMExports();
  for (const file of ['result.json', 'summary.md']) {
    writeFileSync(join(dir, 'result.json'), json);
    writeFileSync(join(dir, 'summary.md'), markdown);
    assert.ok(publish().includes(env.ARCHIVE_URL));
    change = file;
    assert.throws(publish, /evidence changed/);
    assert.equal(change, undefined);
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
    (r, e) => delete e.consumer.inspectedRuns,
    (r, e) => e.browsers.consumer.inspectedRuns = 18,
    (r, e) => e.consumer.checks--,
    (r, e) => e.browsers.consumer.checks--,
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
    [{ consumer: 'failure' }, 'FAIL'], [{ consumer: 'skipped' }, 'BLOCKED'], [{ browsers: 'cancelled', network: 'cancelled' }, 'BLOCKED'],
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
    const summary = publishFixture(dir, { ...workflow(outcomes), REPORT_SHA256: sha(bytes),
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
    const snapshot = workflow();
    const steps = JSON.parse(snapshot.STEP_RESULTS);
    if (download) steps.browsers.outcome = download;
    else delete steps.browsers;
    const job = { ...snapshot, STEP_RESULTS: JSON.stringify(steps), REGRESSION_OUTCOME: test, NETWORK_OUTCOME: audit };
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
      baseline: policy.baseline, rf4: policy.rf4, requireRelease: false, ...evaluate({ ...pair, checkout:{outcome:'success'} }, validators) };
    const network = r.checks.find(c => c.id === 'network');
    assert.equal(network.status, 'FAIL', JSON.stringify(overrides));
    assert.equal(network.evidence, undefined);
    const bytes = JSON.stringify(r);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(r));
    const summary = publishReport(dir, { ...job, CORE_OUTCOME: 'skipped', WINDOWS_OUTCOME: 'skipped',
      STEP_RESULTS: JSON.stringify({ checkout: { outcome: 'success' }, browsers: { outcome: 'success' } }),
      REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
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
  const steps = JSON.stringify({
    checkout: { outcome: 'success', conclusion: 'success', outputs: { commit: env.GITHUB_SHA } },
    inventory: { outcome: 'success', conclusion: 'success', outputs: { sha256: sha(invalid) } },
  });
  const digest = run('./report.mjs', steps);
  const bytes = readFileSync(join(dir, 'result.json'), 'utf8');
  const context = reportContext({ ...env, STEP_RESULTS: steps }, sha(bytes));
  assert.equal(digest, 'context=' + context + '\nsha256=' + sha(bytes) + '\n');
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

test('publication rejects rewritten displayed counts with a matching summary and digest', t => {
  const dir = temporary(t);
  for (const outcomes of [{}, { inputs: 'failure' }, { network: 'skipped' }]) {
    const source = report(false, false, '', outcomes);
    function publish(r, changes) {
      const bytes = JSON.stringify(r);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(r));
      return publishFixture(dir, { ...workflow(outcomes), REPORT_SHA256: sha(bytes),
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

test('CI PASS cannot be published from only the report and Markdown in any mode', t => {
  const dir = temporary(t);
  for (const [stability, strict] of [[false, false], [true, false], [true, true]]) {
    const result = report(stability, strict);
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const settings = { ...env, GITHUB_EVENT_NAME: result.event, INCLUDE_STABILITY: String(stability),
      REQUIRE_RELEASE: String(strict), REPORT_OUTCOME: strict ? 'failure' : 'success', REPORT_SHA256: sha(bytes) };
    assert.match(publishFixture(dir, settings), /CI PASS · Release BLOCKED/);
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
      const states = { [id]: state };
      if (id === 'browsers') { states.network = 'skipped'; steps.network.outcome = 'skipped'; }
      const result = { ...original, ...evaluate(steps, validators) };
      const publish = () => {
        const bytes = JSON.stringify(result);
        writeFileSync(join(dir, 'result.json'), bytes);
        writeFileSync(join(dir, 'summary.md'), renderSummary(result));
        return publishFixture(dir, { ...workflow(states), REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
      };
      const markdown = renderSummary(result);
      assert.ok(publish().startsWith(markdown));
      result.checks.find(c => c.id === id).evidence = validators[id]() ?? {};
      assert.throws(() => renderSummary(result), /Unexpected .* evidence/);
      assert.throws(publish, /Unexpected .* evidence/);
    }
  }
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
  failed.reason = 'schema mismatch';
  assert.throws(check, /Unexpected failure evidence/);
  failed.reason = 'Invalid schemas evidence';
  assert.equal(check(), false);
  failed.evidence = {};
  assert.throws(check, /Unexpected .* evidence/);
  delete failed.evidence;
  const success = result.checks.find(c => c.id === 'rules');
  success.reason = 'contradiction';
  assert.throws(check, /Unexpected success fields/);
  delete success.reason;
  delete success.evidence;
  assert.throws(check, /Missing evidence/);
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
  const initial = JSON.stringify({ checkout: { outcome: 'success', conclusion: 'success', outputs: { commit: env.GITHUB_SHA } } });
  const receipt = run(initial);
  const digest = sha(readFileSync(join(dir, 'result.json')));
  const failed = { ...env, REPORT_OUTCOME: 'failure', CORE_OUTCOME: 'failure', STEP_RESULTS: initial };
  const context = reportContext(failed, digest);
  assert.equal(receipt, 'context=' + context + '\nsha256=' + digest + '\n');
  const job = uploaded({ ...failed, REPORT_SHA256: digest });
  assert.match(verifiedSummary(dir, job), /CI FAIL · Release FAIL/);
  assert.equal(run(initial, { GITHUB_RUN_ATTEMPT: '0' }), '');
  assert.equal(run(initial, { GITHUB_EVENT_NAME: 'unknown' }), '');
  assert.equal(run(initial, { INCLUDE_STABILITY: 'unknown' }), '');
  assert.equal(run('{}'), '');
  assert.equal(run(job.STEP_RESULTS), '');
  assert.equal(sha(readFileSync(join(dir, 'result.json'))), digest);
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
  assert.throws(() => verifiedSummary(dir, { ...job, REPORT_SHA256: undefined }), /report output/);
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
  const steps = { checkout:{outcome:'success'}, schemas: { outcome: 'success', outputs: { sha256: sha(text) } },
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
    return publishReport(dir, { ...env, WINDOWS_OUTCOME: 'skipped', BROWSER_OUTCOME: 'skipped',
      REGRESSION_OUTCOME: 'skipped', NETWORK_OUTCOME: 'skipped', CORE_OUTCOME: outcome === 'skipped' ? 'skipped' : 'success',
      STEP_RESULTS: JSON.stringify(steps), REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(bytes) });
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

test('publication replays each rejected validator with its original step outputs', t => {
  const dir = temporary(t);
  const job = { ...workflow(), INCLUDE_STABILITY: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' };
  const steps = workflowSteps(job, true);
  const { head, run, attempt, event, baseline, rf4, requireRelease, checks } = report(true);
  const observed = new Map();
  const failed = Object.fromEntries(checks.filter(row => row.evidence).map(({ id }) => [id, outputs => {
    observed.set(id, outputs);
    throw new Error(id === 'windows' ? 'Invalid Windows native evidence' : 'private diagnostic');
  }]));
  const result = { head, run, attempt, event, baseline, rf4, requireRelease, ...evaluate(steps, failed, true) };
  const bytes = JSON.stringify(result);
  writeFileSync(join(dir, 'result.json'), bytes);
  writeFileSync(join(dir, 'summary.md'), renderSummary(result));
  const input = uploaded({ ...job, REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
  const display = validators => checkPublication(dir, input, validators, () => {});
  observed.clear();
  const markdown = display(failed);
  assert.match(markdown, /CI FAIL/);
  assert.doesNotMatch(markdown, /private diagnostic/);
  assert.deepEqual([...observed.keys()], Object.keys(failed));
  for (const [id, outputs] of observed) {
    assert.deepEqual(outputs, id === 'network'
      ? { sha256: job.NETWORK_SHA256, browserSha256: job.BROWSER_SHA256 } : steps[id].outputs);
    const pass = checks.find(row => row.id === id).evidence;
    assert.throws(() => display({ ...failed, [id]: () => pass }), new RegExp('Cannot reproduce ' + id + ' rejection'));
    assert.throws(() => display({ ...failed, [id]: undefined }), /Missing validator/);
  }
});

test('publication rejects a stale schema failure after the missing baseline is restored', t => {
  const dir = temporary(t);
  const text = 'Schemas verified: ' + policy.schemas;
  writeFileSync(join(dir, 'schemas.txt'), text);
  const steps = { checkout: { outcome: 'success' }, schemas: { outcome: 'success', outputs: { sha256: sha(text) } } };
  const { head, run, attempt, event, baseline, rf4, requireRelease } = report();
  const result = { head, run, attempt, event, baseline, rf4, requireRelease,
    ...evaluate(steps, verify(dir, head, run, attempt)) };
  assert.equal(result.checks.find(c => c.id === 'schemas').reason, 'Invalid schemas evidence');
  const bytes = JSON.stringify(result);
  writeFileSync(join(dir, 'result.json'), bytes);
  writeFileSync(join(dir, 'summary.md'), renderSummary(result));
  const input = uploaded({ ...env, REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(bytes),
    STEP_RESULTS: JSON.stringify(steps), CORE_OUTCOME: 'skipped', WINDOWS_OUTCOME: 'skipped',
    BROWSER_OUTCOME: 'skipped', REGRESSION_OUTCOME: 'skipped', NETWORK_OUTCOME: 'skipped' });
  assert.match(verifiedSummary(dir, input), /CI FAIL/);
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify(baselineFixture()));
  assert.throws(() => verifiedSummary(dir, input), /Cannot reproduce schemas rejection/);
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
  const settings = { ...uploaded({ ...env, WINDOWS_OUTCOME: 'skipped', BROWSER_OUTCOME: 'skipped', REGRESSION_OUTCOME: 'skipped', NETWORK_OUTCOME: 'skipped', REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(readFileSync(join(dir, 'result.json'))),
    CORE_OUTCOME:'success', STEP_RESULTS:JSON.stringify({checkout:{outcome:'success'},core:{outcome:'failure'},inputs:{outcome:'skipped'},schemas:{outcome:'success',outputs:{sha256:sha(readFileSync(file))}}}),
    }), get ARCHIVE_OUTCOME() {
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

test('publication binds every check to the workflow outcomes and independent step digests', t => {
  const dir = temporary(t);
  for (const long of [false, true]) {
    const result = report(long);
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const inputs = { ...workflow(), INCLUDE_STABILITY: String(long), GITHUB_EVENT_NAME: result.event,
      REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'success' };
    const publish = changes => publishFixture(dir, { ...inputs, ...changes });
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
  assert.equal(summary.ARCHIVE_DIGEST, '${{ steps.archive.outputs.artifact-digest }}');
  assert.equal(source.STEP_RESULTS, '${{ toJSON(steps) }}');
  assert.equal(source.A07_RECEIPT, '${{ inputs.a07_receipt }}');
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
      return publishFixture(dir, { ...workflow(), STEP_RESULTS: JSON.stringify(steps),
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
  // The Python observer rounds exact ties to even, including .125 s.
  const tie = altered(source, ({ stability: s }) => {
    s.samples.observed_ns = 7_200_125_000_000;
    s.report.resources.elapsed_s = 7200.12;
  });
  assert.ok(accepts(tie, false, true));
  assert.equal(accepts(altered(tie, e => e.stability.report.resources.elapsed_s = 7200.13), false, true), false);
  // Each observation gap and the exit tail must be strictly below five seconds.
  const sparse = altered(source, ({ stability: s }) => {
    s.report.resources.samples = 1440;
    s.report.window_rss.quarter_samples = s.report.window_processes.quarter_samples = 3;
    s.samples.root_fds.quarter_samples = s.samples.tree_fds.quarter_samples = 360;
    s.samples.observed_ns = 1441 * 4_999_999_999;
    s.report.resources.elapsed_s = 7205;
  });
  assert.ok(accepts(sparse, false, true));
  assert.equal(accepts(altered(sparse, e => e.stability.samples.observed_ns++), false, true), false);
  const tight = altered(source, ({ stability: s }) => {
    s.children.worker_ns = s.samples.observed_ns + 56_289_002_000;
  });
  assert.ok(accepts(tight, false, true));
  assert.equal(accepts(altered(tight, e => e.stability.children.worker_ns--), false, true), false);
  const partial = report(true, false, '', { rules: 'failure' });
  assert.equal(checkedOutcome(partial, false, true), false);
  for (const alter of [
    s => delete s.report, s => s.inputs.browserLock = sha('wrong'), s => s.attempt = '1',
    s => s.failure = true, s => s.inputs.error = true, s => s.children.failure = true,
    s => s.samples.failure = true, s => s.report.resources.failure = true, s => s.report.limits = 'no limits',
    s => s.report.elapsed_ms--, s => s.report.resources.elapsed_s--, s => s.samples.observed_ns--,
    s => s.report.elapsed_ms++, s => s.report.resources.elapsed_s += 0.001, s => s.report.resources.peak_cpu_pct = 1.003,
    s => s.report.resources.peak_cpu_pct = 10_000_000_000_000,
    s => s.report.structural_checks = 'FAIL', s => s.report.resources.smoke = true,
    s => s.report.resources.checks_ok = false, s => s.report.resources.inputs_unchanged = false,
    s => s.report.resources.duration_and_pages_met = false, s => s.report.resources.exit_code++,
    s => s.report.resources.zombies++, s => s.report.resources.surviving++, s => s.children.empty = false,
    s => s.report.per_backend--, s => s.report.rounds--, s => s.report.pages--,
    s => Object.assign(s.report, { rounds: 16, pages: 192, per_backend: 64 }),
    s => s.report.elapsed_ms += 6, s => s.report.resources.samples++,
    s => s.samples.root_fds.last_median += 5, s => s.report.window_processes.last_median += 3,
    s => s.children.worker_ns = s.samples.observed_ns,
    s => s.children.checked_ns--, s => s.report.resources.peak_rss = 0,
    s => s.overlap.peak--, s => s.nativeCases--, s => delete s.hashes['round-0.json'],
    s => s.hashes['round-1.json'] = s.hashes['round-0.json'],
    s => s.hashes['observer.ndjson'] = s.hashes['samples.ndjson'],
  ]) {
    for (const original of [source, partial])
      assert.throws(() => checkedOutcome(altered(original, e => alter(e.stability)), false, true), undefined, String(alter));
  }
});

function altered(source, change) {
  const copy = structuredClone(source);
  change(Object.fromEntries(copy.checks.map(c => [c.id, c.evidence])));
  return copy;
}

test('G12 rejects contradictory supporting evidence and duplicated TAP in complete and partial reports', () => {
  for (const schemas of ['failure', 'cancelled', 'skipped']) {
    const original = report(false, false, '', { schemas });
    assert.equal(checkedOutcome(original, false, false), false);
    const changed = altered(original, e => e.baseline.sha256['schemas/record.schema.json'] = sha('wrong'));
    assert.throws(() => checkedOutcome(changed, false, false));
  }
  for (const outcomes of [{}, { inputs: 'failure' }, { inputs: 'cancelled' }, { inputs: 'skipped' }]) {
    const original = report(false, false, '', outcomes);
    assert.equal(checkedOutcome(original, false, false), !outcomes.inputs);
    for (const change of [
      e => e.rules.failure = true, e => e.schemas.status = 'FAIL', e => e.readonly.network = 1,
      e => e.baseline.failure = true, e => e.baseline.sha256.unexpected = sha('extra'),
      e => e.baseline.changedTests = ['A\ttests/a', 'M\ttests/a'],
      e => e.baseline.changedTests = ['A\texamples/other.mjs'],
      e => e.baseline.changedTests = ['FAIL\ttests/other.mjs'],
      e => e.core.failure = true, e => e.core.parts[0].cancelled = 1,
      e => e.core.parts[0].failure = true, e => e.core.parts[7].hashes.extra = sha('other'),
      e => e.core.parts[0].hashes.tap = e.core.parts[1].hashes.tap,
    ]) assert.throws(() => checkedOutcome(altered(original, change), false, false), undefined, String(change));
  }
});

test('G12 binds baseline and schema output bytes and separates independent report digests', () => {
  for (const outcomes of [{}, { inputs: 'failure' }, { core: 'skipped' }, { browsers: 'cancelled' }]) {
    const original = report(true, false, '', outcomes);
    assert.equal(checkedOutcome(original, false, true), !Object.keys(outcomes).length);
    for (const change of [
      e => e.baseline.checkedAt = new Date(1).toISOString(),
      e => e.baseline.tree = '2'.repeat(40),
      e => e.baseline.changedTests = ['M\ttests/cli.test.mjs'],
      e => e.schemas.reportSha256 = sha('Schemas verified: ' + (policy.schemas - 1) + '\n'),
      e => e.readonly.reportSha256 = e.compatibility.reportSha256,
      e => e.readonly.reportSha256 = e.consumer.sha256,
      e => e.readonly.reportSha256 = e.baseline.sha256['schemas/record.schema.json'],
      e => e.readonly.reportSha256 = e.network.inputs.dependencies,
      e => e.windows.reportSha256 = e.windows.inputs.lock,
      e => e.stability.hashes['children.json'] = e.network.inputs.build,
      e => e.rules.reportSha256 = e.consumer.candidate.hashes['LICENSE'],
      e => e.rules.reportSha256 = e.consumer.candidate.browsers.find(b => b.platform === 'linux-arm64').sha256,
      e => e.stability.hashes['parallel.json'] = e.windows.review.tree,
      e => e.stability.hashes['round-1.json'] = e.rules.reportSha256,
      ...(!outcomes.core ? [
        e => e.readonly.reportSha256 = e.core.trace.coreSha256,
        e => e.rules.reportSha256 = e.core.trace.functions.F01.sha256,
        e => e.core.parts[0].hashes.tap = e.core.trace.functions.F20.sha256,
        e => e.core.parts[0].hashes.tap = e.core.parts[0].hashes.cases,
        e => e.rules.reportSha256 = e.core.parts[1].hashes.tap,
      ] : []),
      ...(outcomes.browsers ? [
        e => e.network.inputs.browserReport = e.network.reportSha256,
        e => e.network.inputs.browserReport = e.rules.reportSha256,
      ] : [e => e.browsers.hashes.tap = e.browsers.hashes.cases]),
      ...(!outcomes.core && !outcomes.browsers ? [
        e => e.browsers.hashes.cases = e.core.parts[1].hashes.cases,
        e => e.browsers.hashes.tap = e.core.parts[1].hashes.tap,
      ] : []),
    ]) assert.throws(() => checkedOutcome(altered(original, change), false, true),
      /Cannot reproduce (baseline|schemas) evidence|Repeated evidence file/, String(change));
  }
});

test('G12 reproduces the A21 digest in successful and partial reports', () => {
  for (const outcomes of [{}, { inputs: 'failure' }, { baseline: 'skipped' }, { core: 'cancelled' }]) {
    const original = report(false, false, '', outcomes);
    const withBytes = text => altered(original, e => e.readonly.reportSha256 = sha(text));
    assert.equal(checkedOutcome(original, false, false), !Object.keys(outcomes).length);
    for (const text of [
      JSON.stringify({ ...readonlyFixture, network: 1 }) + '\n',
      JSON.stringify({ ...readonlyFixture, journal_unchanged: false }),
      JSON.stringify({ ...readonlyFixture, restored: { status: 'success', network: 0 } }),
      JSON.stringify(readonlyFixture).replace('"events":0', '"events":0e0'),
      'missing measurement',
    ]) assert.throws(() => checkedOutcome(withBytes(text), false, false), /Cannot reproduce A21 evidence/);
  }
});

test('A21 raw validation and summary agree on recorded output formats', t => {
  const dir = temporary(t);
  const { readonly } = verify(dir);
  const original = report();
  const record = text => {
    writeFileSync(join(dir, 'readonly.json'), text);
    return readonly({ sha256: sha(text) });
  };
  const { initialized, sync_denied, restored, ...first } = readonlyFixture;
  for (const data of [readonlyFixture, { ...first, initialized, sync_denied, restored }]) {
    for (const indent of [0, 2]) for (const end of ['', '\n', '\r\n']) {
      const text = JSON.stringify(data, null, indent).replaceAll('\n', end || '\n') + end;
      const evidence = record(text);
      assert.deepEqual(evidence, { reportSha256: sha(text) });
      assert.equal(checkedOutcome(altered(original, e => Object.assign(e.readonly, evidence)), false, false), true);
    }
  }
  // No producer appends another blank record or arbitrary trailing data.
  const extra = JSON.stringify(readonlyFixture) + '\n\n';
  assert.throws(() => record(extra), /Cannot reproduce A21 evidence/);
  const changed = altered(original, e => e.readonly.reportSha256 = sha(extra));
  assert.throws(() => checkedOutcome(changed, false, false), /Cannot reproduce A21 evidence/);
});

test('G12 separates the shared package from source inputs even when all jobs agree', () => {
  for (const outcomes of [{}, { consumer: 'failure' }, { browsers: 'skipped' }, { windows: 'cancelled' }]) {
    const original = report(true, false, '', outcomes);
    assert.equal(checkedOutcome(original, false, true), !Object.keys(outcomes).length);
    const { browsers, windows, network, core } = Object.fromEntries(original.checks.map(c => [c.id, c.evidence]));
    const install = browsers ?? windows;
    const probe = install.probes.chromium.archive;
    const pins = [network.inputs.dependencies, network.inputs.lock, network.inputs.tests, network.inputs.build,
      install.review.tree, install.review.checkedAgainst, probe,
      core.trace.requirementsSha256, core.trace.matrixSha256, core.trace.functions.F01.sha256];
    for (const hash of pins) {
      const changed = altered(original, e => {
        if (e.consumer) e.consumer.sha256 = hash;
        if (e.browsers) e.browsers.consumer.sha256 = hash;
        if (e.windows) e.windows.inputs.packageSha256 = hash;
        e.network.inputs.packageSha256 = e.stability.inputs.packageSha256 = hash;
      });
      assert.throws(() => checkedOutcome(changed, false, true), /Repeated evidence file/);
    }
    assert.throws(() => checkedOutcome(altered(original, e => e.rules.reportSha256 = probe), false, true),
      /Repeated evidence file/);
  }
});

test('G12 validates coordinated totals against the required tests and supporting checks', () => {
  const original = report();
  assert.ok(accepts(original, false));
  for (const change of [
    e => {
      const gap = e.core.tests - (policy.tests + Object.values(policy.coreRegressions).flat().length) + 1;
      for (const key of ['pass', 'tests']) e.core[key] -= gap;
      for (const key of ['pass', 'tests', 'topLevel']) e.core.parts[0][key] -= gap;
    },
    e => e.core.parts[1].hashes.cases = e.core.parts[0].hashes.cases,
    e => Object.assign(e.browsers, { files: 1, pass: 1, tests: 1, topLevel: 1 }),
    e => Object.assign(e.browsers, { tests: policy.browserTests - 1, pass: policy.browserTests - 1 }),
    e => e.browsers.topLevel--, e => e.browsers.files--,
    e => e.rules.fail++, e => e.rules.topLevel--, e => e.rules.skipped++,
    e => delete e.baseline.tree, e => e.baseline.changedTests = ['mismatch'], e => e.baseline.checkedAt = 'invalid',
    e => delete e.baseline.sha256['schemas/record.schema.json'], e => e.baseline.python = 'Python 3.12.0',
    e => e.schemas.schemas--, e => e.architecture.checks--, e => e.compatibility.checks--,
    e => e.architecture.checks++, e => e.compatibility.checks++,
    e => e.architecture.failure = true, e => e.compatibility.failure = true,
    e => e.inventory.installed++, e => e.inventory.installed = 0, e => e.inventory.redistribution_clearance = 'APPROVED',
  ]) assert.equal(accepts(altered(original, change), false), false, String(change));
});

test('G12 checks package counts, reviewed platform trees and delivery materials before display', t => {
  const dir = temporary(t);
  const original = report();
  function publish(result) {
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    return publishFixture(dir, { ...workflow(), REPORT_OUTCOME: 'success', REPORT_SHA256: sha(bytes) });
  }
  assert.match(publish(original), /package checks passed/);
  // An unrelated failure changes the decision, but does not excuse
  // impossible check counts or contradictory evidence on a passing job.
  const partial = report(false, false, '', { rules: 'failure' });
  assert.equal(checkedOutcome(partial, false, false), false);
  for (const change of [
    e => delete e.consumer.integrity, e => e.consumer.integrity = 'sha512-' + sha('bad'),
    e => e.consumer.checks--, e => e.consumer.checks++, e => e.consumer.checks = '39\\n**unexpected**',
    e => e.browsers.consumer.checks--, e => e.browsers.consumer.checks++, e => e.consumer.directDependencies--,
    e => e.inventory.failure = true, e => e.consumer.failure = true,
    e => e.browsers.failure = true, e => e.browsers.hashes.unexpected = sha('extra'),
    e => e.browsers.consumer.review = { status: 'FAIL' },
    e => e.windows.failure = true, e => e.windows.host.failure = true,
    e => e.windows.inputs.failure = true, e => e.windows.timeouts.unexpected = 1,
    e => delete e.windows.inspected, e => e.windows.inspected.initial.cmd--,
    e => e.windows.inspected.reinstalled.powershell++, e => delete e.windows.inspected.reinstalled.sh,
    e => e.windows.inspected.initial.extra = 18,
    e => e.browsers.consumer.dependencyDifferences--, e => e.windows.directDependencies = null,
    e => e.windows.review.installed++, e => e.consumer.review.differences++,
    e => e.windows.review = e.consumer.review, e => delete e.consumer.review.checkedAgainst,
    e => e.browsers.review.tree = e.consumer.review.tree = sha('different tree'),
    e => e.consumer.candidate.hashes['docs/v01-matrix.md'] = sha('other'),
    e => e.consumer.candidate.browsers.pop(),
    e => delete e.consumer.candidate.hashes['LICENSE'],
  ]) {
    const copy = altered(original, change);
    assert.equal(accepts(copy, false), false, String(change));
    assert.throws(() => checkedOutcome(altered(partial, change), false, false), undefined, String(change));
    assert.throws(() => publish(copy), undefined, String(change));
  }
});

test('G12 independently reconstructs blocked consumer resolutions without treating drift as approval', () => {
  const drift = report(false, false, '', {}, e => {
    for (const id of ['consumer', 'windows', 'browsers']) e[id].review = review(e[id].review.platform, true);
  });
  assert.ok(accepts(drift, false));
  assert.equal(drift.releaseChecks.find(c => c.id.startsWith('Consumer dependencies')).status, 'BLOCKED');
  for (const change of [
    e => e.browsers.review.tree = e.consumer.review.tree = sha('other'),
    e => { e.consumer.review.differences++; e.consumer.dependencyDifferences++; },
    e => e.windows.review.installed++, e => delete e.consumer.review.delta,
    e => e.browsers.review.delta.omitted.pop(), e => e.windows.review.delta.sourceOnly.push('unknown'),
    e => e.consumer.review.delta.differences.push({ path: 'node_modules/unknown' }),
  ]) assert.equal(accepts(altered(drift, change), false), false, String(change));
  const approved = report();
  assert.equal(accepts(altered(approved, e => e.consumer.review.delta = {}), false), false);
});

test('G12 checks Windows native versions and timeout bounds from the original workload', () => {
  const original = report();
  assert.ok(accepts(original, false));
  for (const change of [
    e => e.windows.host.python = 'Python 3.10.0', e => delete e.windows.host.sqlite,
    e => e.windows.inputs.native['better-sqlite3'] = '0.0.0', e => delete e.windows.inputs.native,
    e => e.windows.timeouts.http = 1798, e => e.windows.timeouts.browser = 14998,
    e => e.windows.timeouts.stealth = 45000, e => e.windows.timeouts.http = '1800',
    e => delete e.windows.timeouts.stealth,
  ]) assert.equal(accepts(altered(original, change), false), false, String(change));
});

test('G12 reconciles A29 trend populations and child exits including a missing final root', () => {
  const original = report(true);
  assert.ok(accepts(original, false, true));
  assert.ok(accepts(altered(original, e => e.stability.report.node_rss.last_median = 1.5), false, true));
  // The root may already have exited at the last observer sample.
  const missing = (n, key, root, tree) => accepts(altered(original, ({ stability: s }) => {
    const extra = n - s.report.resources.samples;
    s.report.resources.samples = n;
    s.samples.observed_ns += extra * 500_000_000;
    s.report.resources.elapsed_s += extra * 0.5;
    s.samples.root_fds.quarter_samples = Math.floor((n - 1) / 4);
    s.samples.tree_fds.quarter_samples = Math.floor(n / 4);
    s.samples.root_fds[key] = root;
    s.samples.tree_fds[key] = tree;
  }), false, true);
  for (const key of ['first_median', 'last_median']) {
    // One extra tree value. Check both parities with a descriptor peak of 3.
    assert.ok(missing(14400, key, 3, 1.5));
    assert.equal(missing(14400, key, 3, 1), false);
    assert.ok(missing(14404, key, 2, 1));
    assert.equal(missing(14404, key, 2.5, 1), false);
  }
  // The last root quarter may shift by one index with no change in size.
  assert.ok(missing(14401, 'last_median', 2, 1));
  assert.ok(missing(14401, 'last_median', 2.5, 1));
  assert.equal(missing(14401, 'last_median', 3, 1), false);
  assert.ok(missing(14405, 'last_median', 3, 0));
  for (const change of [
    s => s.report.resources.samples = 1, s => s.report.node_rss.quarter_samples++,
    s => s.report.node_rss.first_median = 0, s => s.report.window_processes.first_median = 0,
    s => s.report.window_rss.first_median = 1.25, s => s.report.window_rss.first_median = '1',
    s => s.report.window_rss.failure = true,
    s => s.samples.root_fds.first_median = 2, s => s.samples.root_fds.last_median = 2,
    s => { s.samples.root_fds.quarter_samples--; s.samples.root_fds.last_median = 1.5; },
    s => s.report.window_rss.quarter_samples--, s => s.report.window_processes.quarter_samples++,
    s => s.samples.root_fds.quarter_samples -= 2, s => s.samples.tree_fds.quarter_samples--,
    s => s.samples.tree_fds.last_median = s.samples.peak_fds + 1,
    s => s.children.reaped++, s => s.children.exits['0']--,
    s => s.children.reaped = s.children.exits['0'] = s.children.checked_ns + 1,
    s => s.children.exits = { '00': 2 }, s => s.children.exits = { '256': 2 },
  ]) assert.equal(accepts(altered(original, e => change(e.stability)), false, true), false, String(change));
});

test('publication binds the archive URL, archive digest and report outputs to the actual steps', t => {
  const dir = temporary(t);
  const r = report(), bytes = JSON.stringify(r);
  writeFileSync(join(dir, 'result.json'), bytes);
  writeFileSync(join(dir, 'summary.md'), renderSummary(r));
  const job = uploaded({ ...workflow(), REPORT_OUTCOME: 'success', REPORT_SHA256: sha(bytes) });
  assert.match(publishFixture(dir, job), /CI PASS/);
  for (const change of [
    (s, e) => { e.ARCHIVE_ID = '8'; e.ARCHIVE_URL = env.ARCHIVE_URL.slice(0, -1) + '8'; },
    (s, e) => e.ARCHIVE_DIGEST = sha('other'),
    s => delete s.archive, s => delete s.report, s => delete s.report.outputs.context,
    s => s.archive.outcome = 'cancelled', s => s.report.conclusion = 'failure',
    s => s.archive.outputs['artifact-id'] = '8', s => s.archive.outputs['artifact-url'] += '0',
    s => delete s.archive.outputs['artifact-digest'], s => s.report.outputs.sha256 = sha('other'),
    s => s.report.outputs.context = sha('other context'),
    (s, e) => { e.ARCHIVE_DIGEST = s.archive.outputs['artifact-digest'] = 'bad'; },
  ]) {
    const altered = { ...job }, steps = JSON.parse(job.STEP_RESULTS);
    change(steps, altered);
    altered.STEP_RESULTS = JSON.stringify(steps);
    assert.throws(() => publishFixture(dir, altered), undefined, String(change));
  }
});

test('publication preserves workflow identity and pre-upload outcomes even for failed jobs', t => {
  const dir = temporary(t);
  const r = report();
  const inputs = { ...workflow(), CORE_OUTCOME: 'failure' };
  const steps = JSON.parse(inputs.STEP_RESULTS);
  steps.core.outcome = 'skipped';
  inputs.STEP_RESULTS = JSON.stringify(steps);
  const validators = Object.fromEntries(r.checks.map(c => [c.id, () => c.evidence]));
  delete r.coverage; // A failed core job has no trace from which to derive coverage.
  Object.assign(r, evaluate(workflowSteps(inputs, false), validators));
  const bytes = JSON.stringify(r);
  writeFileSync(join(dir, 'result.json'), bytes);
  writeFileSync(join(dir, 'summary.md'), renderSummary(r));
  const job = uploaded({ ...inputs, REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(bytes) });
  assert.match(publishFixture(dir, job), /CI FAIL/);
  const snapshot = JSON.parse(job.STEP_RESULTS);
  const show = (steps, extra) => publishFixture(dir, { ...job, ...extra, STEP_RESULTS: JSON.stringify(steps) });
  // The JSON object order may change when Actions appends report and archive.
  assert.match(show(Object.fromEntries(Object.entries(snapshot).reverse())), /CI FAIL/);
  for (const change of [
    s => s.checkout.outputs.commit = 'b'.repeat(40), s => delete s.checkout.outputs.commit,
    s => s.consumer.conclusion = 'failure', s => delete s.core,
    s => s.core.outcome = s.core.conclusion = 'success',
    s => s.core.outcome = s.core.conclusion = 'unexpected',
    s => s.core.outcome = s.core.conclusion = 'failure',
    s => s.rules.outputs.sha256 = sha('other'),
  ]) {
    const copy = structuredClone(snapshot);
    change(copy);
    assert.throws(() => show(copy), undefined, String(change));
  }
  const copy = structuredClone(snapshot);
  copy.core.outcome = copy.core.conclusion = 'failure';
  // A failed download masks a changed producer in the aggregate.
  const failedDownload = uploaded({ ...inputs, STEP_RESULTS: JSON.stringify({
    ...steps, core: { outcome: 'failure' },
  }), REPORT_OUTCOME: 'failure', REPORT_SHA256: sha(bytes) });
  assert.match(publishFixture(dir, failedDownload), /CI FAIL/);
  assert.throws(() => publishFixture(dir, { ...failedDownload, CORE_OUTCOME: 'success' }), /inputs changed/);
  assert.throws(() => show(copy, { CORE_OUTCOME: 'success' }));
  for (const [server, repo] of [['https://github.com', 'other/repo'], ['https://other.invalid', 'example/project']]) {
    const link = server + '/' + repo + '/actions/runs/42/artifacts/7';
    const other = structuredClone(snapshot);
    other.archive.outputs['artifact-url'] = link;
    assert.throws(() => show(other, { ARCHIVE_URL: link, GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server }));
  }
});

test('G12 compares coordinated build and test digests with the local checkout', t => {
  const dir = temporary(t);
  const foreign = sha('other checkout');
  for (const diagnostic of [false, true]) {
    const original = report(true);
    const input = { ...workflow(), GITHUB_EVENT_NAME: 'workflow_dispatch', INCLUDE_STABILITY: 'true' };
    const steps = JSON.parse(input.STEP_RESULTS);
    if (diagnostic) {
      steps.baseline.outcome = steps.rules.outcome = 'failure';
      input.STEP_RESULTS = JSON.stringify(steps);
      const validators = Object.fromEntries(original.checks.map(c => [c.id, () => c.evidence]));
      Object.assign(original, evaluate(workflowSteps(input, true), validators, true));
    }
    const publish = result => {
      const bytes = JSON.stringify(result);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(result));
      return publishFixture(dir, { ...input, REPORT_OUTCOME: diagnostic ? 'failure' : 'success', REPORT_SHA256: sha(bytes) });
    };
    assert.match(publish(original), diagnostic ? /CI FAIL/ : /CI PASS/);
    for (const change of [
      e => {
        e.core.build = e.browsers.build = foreign;
        e.network.inputs.build = e.windows.inputs.build = e.stability.inputs.build = foreign;
      },
      e => {
        if (e.baseline) e.baseline.testsSha256 = foreign;
        e.core.testsSha256 = e.browsers.testsSha256 = foreign;
        e.network.inputs.tests = e.windows.inputs.tests = e.stability.inputs.tests = foreign;
      },
      e => e.browsers.files++,
      e => {
        if (e.baseline) e.baseline.testFiles += 8;
        e.core.files += 8;
        for (const part of e.core.parts) part.files++;
      },
    ]) assert.throws(() => publish(altered(original, change)), undefined, String(change));
  }
});

test('G12 ties each shard to its reviewed counts and per-file case digest', () => {
  const original = report();
  assert.ok(accepts(original, false));
  for (const change of [
    ([a, b]) => { [a.hashes.cases, b.hashes.cases] = [b.hashes.cases, a.hashes.cases]; },
    ([a, b]) => { for (const key of ['tests', 'pass', 'topLevel']) { a[key]++; b[key]--; } },
    ([a]) => a.suites++,
    ([a]) => a.topLevel--,
  ]) assert.equal(accepts(altered(original, e => change(e.core.parts)), false), false, String(change));
});

test('Windows summary rechecks the original job, transfer and receipt even in a failed run', t => {
  const dir = temporary(t);
  for (const otherFailure of [false, true]) {
    const result = report(false, false, '', otherFailure ? { inputs: 'failure' } : {});
    const show = (overrides = {}) => {
      const bytes = JSON.stringify(result);
      writeFileSync(join(dir, 'result.json'), bytes);
      writeFileSync(join(dir, 'summary.md'), renderSummary(result));
      return publishFixture(dir, { ...workflow(otherFailure ? { inputs: 'failure' } : {}), REPORT_SHA256: sha(bytes),
        REPORT_OUTCOME: otherFailure ? 'failure' : 'success', ...overrides });
    };
    assert.match(show(), /Windows x64 10\.0\.26100, 18 native cases/);
    for (const override of [
      { WINDOWS_SHA256: '' }, { WINDOWS_SHA256: sha('other') }, { WINDOWS_OUTCOME: 'failure' },
      { WINDOWS_OUTCOME: 'skipped' }, workflow(otherFailure ? { inputs: 'failure', windows: 'cancelled' } : { windows: 'cancelled' }), { STEP_RESULTS: '' },
    ]) assert.throws(() => show(override));
    result.checks.find(c => c.id === 'windows').evidence.cases++;
    assert.throws(() => show());
  }
});

test('G12 distinguishes completed producers from unavailable core and stability downloads', t => {
  const dir = temporary(t);
  for (const [job, download, expected] of [
    ['success', 'skipped', 'BLOCKED'], ['success', 'cancelled', 'BLOCKED'],
    ['success', 'failure', 'FAIL'], ['success', undefined, 'FAIL'], ['success', 'unknown', 'FAIL'],
    ['failure', 'skipped', 'FAIL'], ['cancelled', 'skipped', 'BLOCKED'],
    ['skipped', 'skipped', 'NOT_RUN'], ['skipped', 'failure', 'FAIL'],
    [undefined, 'success', 'FAIL'], ['unknown', 'success', 'FAIL'],
  ]) for (const id of ['core', 'stability']) {
    const input = { ...workflow(), INCLUDE_STABILITY: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch',
      [id === 'core' ? 'CORE_OUTCOME' : 'STABILITY_OUTCOME']: job };
    const steps = JSON.parse(input.STEP_RESULTS);
    if (download === undefined) delete steps[id];
    else steps[id].outcome = download;
    input.STEP_RESULTS = JSON.stringify(steps);
    const step = workflowSteps(input, true)[id];
    assert.equal(step.outputs, undefined);
    const result = report(true, false, '', { [id]: step.outcome });
    assert.deepEqual(result.checks.find(c => c.id === id), { id, status: expected });
    const release = id === 'core' && expected === 'NOT_RUN' ? 'BLOCKED' : expected;
    assert.equal(result.releaseChecks.find(c => c.id.startsWith('A29 ')).status, release);
    if (id === 'stability') assert.equal(result.coverage.acceptance.A29, release);
    else assert.equal(result.coverage, undefined);
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, 'result.json'), bytes);
    writeFileSync(join(dir, 'summary.md'), renderSummary(result));
    const publish = () => publishFixture(dir, { ...input, REPORT_SHA256: sha(bytes), REPORT_OUTCOME: 'failure' });
    if (download === 'unknown') {
      assert.throws(publish, new RegExp('Unknown workflow outcome: ' + id));
      continue;
    }
    const summary = publish();
    assert.ok(summary.includes('| ' + id + ' | ' + expected + ' |'));
    assert.ok(summary.includes('| A29 two-hour stability on candidate | ' + release + ' |'));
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
    const input = { ...workflow(), WINDOWS_OUTCOME: job };
    const steps = JSON.parse(input.STEP_RESULTS);
    if (download === undefined) delete steps.windows;
    else steps.windows.outcome = download;
    input.STEP_RESULTS = JSON.stringify(steps);
    const windows = windowsOutcome(download && { outcome: download }, input);
    assert.equal(windows.outputs, undefined);
    const result = report(false, false, '', { windows: windows.outcome });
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
    if (download === 'unknown') {
      assert.throws(publish, /Unknown workflow outcome: windows/);
      continue;
    }
    const text = publish();
    assert.doesNotMatch(text, /native cases across three backends/);
    assert.ok(text.includes('| Windows x86_64 locked builds and native acceptance | ' + expected + ' |'));
    row.evidence = report().checks.find(c => c.id === 'windows').evidence;
    assert.throws(publish, /Unexpected .* evidence/);
  }
});
