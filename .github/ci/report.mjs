import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkRequiredChildren, consumerReport } from '../../scripts/dependency-inventory.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { buildDigest, buildFiles, coreFiles, sha, shards, testsDigest } from './core.mjs';
import { checkCore, checkNames, checkTopLevelTests, decodeText, totals } from './evidence.mjs';
import { verifyBrowsers } from './browsers.mjs';
import { verifyWindows } from './native-report.mjs';
import { candidate } from './candidate.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';
import { labels, trace, coverage, complete } from './trace.mjs';
import { checkBaselineMetadata, checkSchemas, sameCandidate } from './summary-evidence.mjs';
import { readSteps, reportContext } from './workflow-receipt.mjs';
import { verifyNetwork } from './network.mjs';
import policy from './pr21.json' with { type: 'json' };

const required = ['checkout', 'node', 'python', 'environment', 'rules', 'baseline', 'build',
  'schemas', 'inventory', 'rf4', 'architecture', 'compatibility', 'readonly', 'consumer', 'core', 'browsers', 'network', 'windows', 'inputs'];
const checkIds = stability => stability ? [...required, 'stability'] : required;
const stepOnly = new Set(['checkout', 'node', 'python', 'environment', 'build', 'rf4', 'inputs']);

function checkList(report, names) {
  assert.equal(report.status, 'PASS');
  return checkNames(report.checks, names);
}

function checkPackage(report, filename, bytes) {
  checkList(report, policy.consumer);
  assert.equal(report.package, filename);
  assert.equal(report.sha256, sha(bytes), 'Consumer tested a different tarball');
  return { package: filename, sha256: report.sha256, checks: report.checks.length };
}

export function checkConsumer(report, filename, bytes) {
  const evidence = checkPackage(report, filename, bytes);
  // The browser job also runs every ordinary check. Its report cannot prove
  // that a fresh install works without an explicit browser manifest.
  assert.ok(!Object.hasOwn(report, 'browserProbes') &&
    !policy.browserConsumer.some(name => report.checks.includes(name)), 'Unexpected browser evidence in non-browser report');
  return evidence;
}

function checkLayout(report, pkg, built = buildFiles()) {
  const paths = new Set(pkg.files.map(f => f.path));
  const assets = ['scripts/install-browsers.mjs', 'examples/python-consumer.py',
    'browsers.lock.json', 'browser-locks/win32-x64.json', 'browser-locks/linux-arm64.json', ...readdirSync('schemas').map(f => 'schemas/' + f)];
  assert.equal(pkg.entryCount, pkg.files.length);
  assert.equal(pkg.entryCount, paths.size);
  assert.equal(report.files, pkg.entryCount);
  assert.equal(report.buildFiles, built.length);
  assert.equal(report.assets, assets.length);
  for (const name of ['package.json', 'dist/cli/index.js', ...built, ...assets]) assert.ok(paths.has(name), name);
}

export function checkBrowserConsumer(report, bytes, { probes, pkg, built }) {
  const evidence = checkPackage(report, pkg.filename, bytes);
  checkLayout(report, pkg, built);
  checkNames(report.checks, policy.browserConsumer);
  assert.ok(probes);
  assert.deepEqual(report.browserProbes, probes, 'Installed CLI and SDK probes differ');
  const directDependencies = checkResolution(report.consumerDependencies);
  return { ...evidence, directDependencies, dependencyDifferences: report.consumerDependencies.differences.length };
}

// A downloaded artifact alone is not evidence that the producer succeeded.
export function browserStep(download, outcome, sha256) {
  if (download?.outcome === 'failure' || outcome === 'failure') return { outcome: 'failure' };
  if (outcome !== 'success') return { outcome };
  return { outcome: download?.outcome, outputs: { sha256 } };
}

// The regression and audit run sequentially in a shared job. Failure of
// one must not turn a skipped sibling into an observed test failure.
export function browserOutcomes(download, env) {
  const { BROWSER_OUTCOME: job, REGRESSION_OUTCOME: test, NETWORK_OUTCOME: audit } = env;
  const step = (outcome, pin) => {
    if (outcome === 'skipped' || outcome === 'cancelled') return { outcome };
    if (outcome === 'failure') return { outcome: 'failure' };
    if (job !== 'success' && outcome === 'success' && [test, audit].includes('failure'))
      return { outcome: 'cancelled' }; // failed sibling, no verified download
    if (job === 'success' && outcome !== 'success') return { outcome: 'failure' };
    return browserStep(download, job, pin);
  };
  return { browsers: step(test, env.BROWSER_SHA256), network: step(audit, env.NETWORK_SHA256) };
}

export function checkInventory(r) {
  const archive = decodeJson(readFileSync('docs/evidence/v01-npm-notices.json'), 'npm notices', false);
  assert.equal(archive.lock_sha256, sha(readFileSync('package-lock.json')));
  assert.equal(r.lock_sha256, archive.lock_sha256);
  assert.equal(r.platform, 'linux');
  assert.ok(['x64', 'arm64'].includes(r.architecture));
  const lock = JSON.parse(readFileSync('package-lock.json')).packages;
  const builds = JSON.parse(readFileSync('browsers.lock.json')).builds;
  assert.equal(r.browser_lock_sha256, sha(readFileSync('browsers.lock.json')));
  assert.deepEqual(r.external_browser_artifacts, Object.entries(builds)
    .map(([name, build]) => ({ name, version: build.version, sha256: build.archive_sha256 })));
  assert.equal(r.redistribution_clearance, 'NOT_ASSESSED');
  assert.equal(r.dependency_count, r.packages.length);
  assert.deepEqual(r.packages.map(p => p.path).sort(), Object.keys(lock).filter(Boolean).sort());
  assert.deepEqual(Object.keys(archive.packages).sort(), Object.keys(lock).filter(Boolean).sort());
  const licenses = {};
  for (const p of r.packages) {
    assert.equal(p.version, lock[p.path].version);
    assert.equal(p.license, lock[p.path].license);
    assert.equal(typeof p.installed, 'boolean');
    assert.ok(p.installed || lock[p.path].optional === true);
    const pin = lock[p.path];
    // Both qualification hosts use glibc. Optional binaries for the other
    // platforms are reviewed from the archive, never from node_modules.
    const applies = (list, value) => list === undefined || list.includes(value);
    assert.equal(p.installed, applies(pin.os, r.platform) && applies(pin.cpu, r.architecture) && applies(pin.libc, 'glibc'));
    assert.ok(Array.isArray(p.notices));
    assert.deepEqual(p.notices, p.installed ? archive.packages[p.path] : [], p.path);
    assert.ok(p.installed || p.notices.length === 0);
    assert.equal(new Set(p.notices.map(n => n.name)).size, p.notices.length);
    for (const notice of p.notices) {
      assert.ok(notice.name.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\')));
      assert.match(notice.name.split('/').at(-1), /^(?:licen[cs]e|notice|copyright|copying|attribution|third[_. -]party)(?:[. _-]|$)/i);
      assert.match(notice.sha256, /^[a-f0-9]{64}$/);
    }
    licenses[p.license] = (licenses[p.license] ?? 0) + 1;
  }
  assert.ok(r.packages.some(p => p.notices.length), 'Missing all installed licence files');
  assert.deepEqual(r.declarations, licenses);
  assert.deepEqual(r.explicit_review, r.packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p => p.path));
  assert.equal(r.installed, r.packages.filter(p => p.installed).length);
}

const parentPackage = path => path.slice(0, Math.max(0, path.lastIndexOf('/node_modules/')));

// Resolve the installed copy, including a scoped package nested under the
// consumer. A lock entry omitted on this platform cannot satisfy an import.
function resolveInstalled(installed, parent, name) {
  for (;;) {
    const path = (parent ? parent + '/' : '') + 'node_modules/' + name;
    if (installed.has(path)) return installed.get(path);
    if (!parent) return;
    parent = parentPackage(parent);
  }
}

function checkConsumerTree(inventory, lock) {
  const root = 'node_modules/' + lock.name;
  const installed = new Map(inventory.filter(row => row.installed).map(row => [row.path, row]));
  const direct = Object.entries(lock.packages[''].dependencies);
  for (const [name, version] of direct) {
    const actual = resolveInstalled(installed, root, name);
    const pin = lock.packages['node_modules/' + name];
    assert.ok(actual && actual.version === version && actual.integrity === pin.integrity &&
      actual.license === pin.license, 'Missing or changed direct dependency: ' + name);
  }

  // For identical tarballs we know which imports must be resolvable even
  // after npm relocates a package. Only the live installer has the complete
  // dependency graph of newly resolved transitive versions.
  const known = new Map();
  for (const [path, pin] of Object.entries(lock.packages)) {
    if (path) known.set(pin.integrity, { ...pin, name: path.split('node_modules/').at(-1) });
  }
  for (const { path, version, license, integrity, installed: present } of inventory) {
    assert.notEqual(path, root, 'Consumer inventory includes the project itself');
    assert.match(path, /^node_modules\//);
    const names = path.slice('node_modules/'.length).split('/node_modules/');
    for (const name of names) assert.match(name, /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/, path);
    assert.ok([version, license].every(s => typeof s === 'string' && s.trim()), path);
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path);
    assert.equal('sha512-' + Buffer.from(integrity.slice(7), 'base64').toString('base64'), integrity, path);
    const pin = known.get(integrity);
    if (pin) assert.ok(pin.name === names.at(-1) && pin.version === version && pin.license === license,
      'Inconsistent metadata for locked tarball: ' + path);
    if (!present) continue;
    const parent = parentPackage(path);
    assert.ok(!parent || parent === root || installed.has(parent), 'Missing consumer parent: ' + parent);
    checkRequiredChildren(path, pin, name => resolveInstalled(installed, path, name));
  }
  return direct.length;
}

function consumerInventory(deps, lock) {
  const pins = new Map(Object.entries(lock.packages));
  pins.delete('');
  for (const path of deps.sourceOnly) pins.delete(path);
  for (const pin of deps.differences) pins.set(pin.path, pin);
  const omitted = new Set(deps.omitted);
  return Array.from(pins, ([path, { version, license, integrity }]) =>
    ({ path, version, license, integrity, installed: !omitted.has(path) }));
}

function platformOmissions(lock, platform) {
  assert.ok(['win32-x64', 'linux-x64', 'linux-arm64'].includes(platform));
  const [os, cpu] = platform.split('-');
  return Object.entries(lock.packages).filter(([, pin]) =>
    (pin.os && !pin.os.includes(os)) || (pin.cpu && !pin.cpu.includes(cpu)) ||
    (pin.libc && (os !== 'linux' || !pin.libc.includes('glibc')))).map(([path]) => path).sort();
}

// Replay the consumer's delta against the checkout lock. An empty or edited
// differences list must not hide a different installation behind the same hash.
export function checkResolution(deps) {
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const inventory = consumerInventory(deps, lock);
  assert.deepEqual(deps, consumerReport(inventory, lock));
  return checkConsumerTree(inventory, lock);
}

// Consumers resolve transitive ranges independently of the source lock.
// A new resolution remains visible in regular CI and blocks release review.
export function reviewConsumer(deps, platform) {
  const bytes = readFileSync('docs/evidence/v01-consumer-notices.json');
  const catalog = decodeJson(bytes, 'consumer notice inventory', false);
  const lock = readFileSync('package-lock.json');
  assert.equal(catalog.lock_sha256, sha(lock));
  assert.deepEqual(Object.keys(catalog.packages), catalog.differences.map(pin => pin.path));
  for (const files of Object.values(catalog.packages)) {
    assert.ok(files.length > 0 && new Set(files.map(f => f.name)).size === files.length);
    for (const row of files) {
      assert.ok(row.name.split('/').every(p => p && p !== '.' && p !== '..' && !p.includes('\\')));
      assert.match(row.sha256, /^[0-9a-f]{64}$/);
    }
  }
  const same = isDeepStrictEqual(catalog.sourceOnly, deps.sourceOnly) &&
    isDeepStrictEqual(catalog.differences, deps.differences);
  if (same) {
    const omitted = platformOmissions(JSON.parse(lock), platform);
    assert.deepEqual(deps.omitted, omitted, 'Different optional platform packages');
  }
  return { status: same ? 'PASS' : 'BLOCKED', platform, checkedAgainst: sha(bytes), installed: deps.installed,
    tree: deps.sha256, differences: deps.differences.length,
    ...(same ? {} : { delta: { sourceOnly: deps.sourceOnly, differences: deps.differences, omitted: deps.omitted } }) };
}

// A reviewed tree is reproducible from the notice catalogue and platform
// omissions. A blocked review carries the delta needed for the same replay.
function checkConsumerReviews(checks) {
  const rows = checks.filter(c => c.status === 'PASS' && ['inventory', 'consumer', 'browsers', 'windows'].includes(c.id));
  if (!rows.length) return;
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const direct = Object.keys(lock.packages[''].dependencies).length;
  const reviewed = new Map();
  let bytes;
  for (const { id, evidence } of rows) {
    if (id === 'inventory') {
      assert.equal(evidence.redistribution_clearance, 'NOT_ASSESSED');
      const omitted = platformOmissions(lock, 'linux-x64');
      assert.equal(evidence.installed, Object.keys(lock.packages).length - 1 - omitted.length);
      continue;
    }
    const install = id === 'browsers' ? evidence.consumer : evidence;
    assert.equal(install.directDependencies, direct);
    const platform = id === 'windows' ? 'win32-x64' : 'linux-x64';
    const { review } = evidence;
    bytes ??= readFileSync('docs/evidence/v01-consumer-notices.json');
    assert.equal(review.checkedAgainst, sha(bytes));
    assert.equal(review.platform, platform);
    assert.ok(Number.isSafeInteger(review.installed) && review.installed >= direct);
    assert.ok(Number.isSafeInteger(review.differences) && review.differences >= 0);
    if (id !== 'windows') assert.equal(install.dependencyDifferences, review.differences);
    assert.match(review.tree, /^[a-f0-9]{64}$/);
    if (review.status === 'BLOCKED') {
      const deps = consumerReport(consumerInventory(review.delta, lock), lock);
      assert.equal(checkResolution(deps), direct);
      assert.deepEqual(review, reviewConsumer(deps, platform), id + ' unreviewed resolution');
      continue;
    }
    assert.equal(review.status, 'PASS');
    assert.ok(!Object.hasOwn(review, 'delta'), 'Unexpected reviewed delta');
    if (!reviewed.has(platform)) {
      const catalog = decodeJson(bytes, 'consumer notice inventory', false);
      const deps = { ...catalog, omitted: platformOmissions(lock, platform) };
      reviewed.set(platform, consumerReport(consumerInventory(deps, lock), lock));
    }
    const expected = reviewed.get(platform);
    assert.equal(review.tree, expected.sha256);
    assert.equal(review.installed, expected.installed);
    assert.equal(review.differences, expected.differences.length);
  }
}

export function checkArchitecture(r, files) {
  assert.equal(r.baseline, policy.rf4);
  assert.equal(r.schemas, policy.schemas);
  assert.equal(r.unchanged_test_files, policy.rf4TestFiles - policy.rf4Revisions.length);
  assert.ok(Array.isArray(r.revised_test_files));
  assert.deepEqual([...r.revised_test_files].sort(), policy.rf4Revisions);
  assert.equal(r.modules, files.filter(file => file.endsWith('.js')).length);
  assert.equal(r.declarations, files.filter(file => file.endsWith('.d.ts')).length);
  assert.ok(r.modules > 0 && r.modules === r.declarations);
  return checkList(r, policy.architecture);
}

// A previous run's tgz, pack.json and consumer.json can be consistent with
// each other. Independently reproduce the pack manifest from this checkout.
export function checkPack(pack, cwd = process.cwd()) {
  const npm = process.env.npm_execpath;
  const args = ['pack', '--ignore-scripts', '--offline', '--dry-run', '--json'];
  const output = execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args,
    { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 120000 });
  assert.deepEqual(pack, JSON.parse(output), 'Package does not match this checkout and build');
}

export function verify(dir, head, run, attempt, stability = false) {
  const read = name => decodeText(readFileSync(join(dir, name)));
  const json = name => decodeJson(readFileSync(join(dir, name + '.json')), name, false);
  const recorded = (file, validate) => outputs => {
    const bytes = readFileSync(join(dir, file));
    const reportSha256 = sha(bytes);
    assert.equal(outputs?.sha256, reportSha256, 'Missing or mismatched step output: ' + file);
    return { ...validate(file.endsWith('.json') ? decodeJson(bytes, file, false) : decodeText(bytes)), reportSha256 };
  };
  return {
    rules: recorded('report-tests.tap', tap => {
      const results = [];
      const counts = totals(tap, results);
      assert.ok(counts.tests >= policy.rules.length, 'Missing CI tests');
      checkTopLevelTests(results, policy.rules);
      return counts;
    }),
    baseline: recorded('baseline.json', info => {
      assert.equal(info.baseline, policy.baseline);
      assert.match(head, /^[a-f0-9]{40}$/);
      assert.equal(info.head, head);
      assert.equal(info.tree, execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim());
      checkBaselineMetadata(info);
      assert.equal(info.node, 'v' + readFileSync('.nvmrc', 'utf8').trim());
      assert.equal(info.platform, 'linux');
      assert.equal(info.arch, 'x64');
      assert.equal(info.node, process.version);
      assert.equal(info.testFiles, coreFiles().length);
      assert.equal(info.testsSha256, testsDigest(), 'Test inputs differ from the baseline step');
      assert.equal(info.version, JSON.parse(readFileSync('package.json')).version);
      for (const file of ['package.json', 'package-lock.json', 'browsers.lock.json']) {
        assert.equal(info.sha256[file], sha(readFileSync(file)));
      }
      return info;
    }),
    schemas: recorded('schemas.txt', text => {
      assert.equal(text.trim(), 'Schemas verified: ' + policy.schemas);
      return checkSchemas(json('baseline'));
    }),
    inventory: recorded('dependencies.json', r => {
      assert.equal(r.status, 'INVENTORY_VERIFIED');
      assert.equal(r.lock_sha256, sha(readFileSync('package-lock.json')));
      assert.equal(r.version, json('baseline').version);
      assert.equal(r.platform, 'linux');
      assert.equal(r.architecture, 'x64');
      checkInventory(r);
      return { installed: r.installed, redistribution_clearance: r.redistribution_clearance };
    }),
    architecture: recorded('architecture.json', r => checkArchitecture(r, buildFiles())),
    compatibility: recorded('compatibility.json', r => {
      assert.equal(r.previous_commit, policy.rf4);
      assert.equal(r.journal_format, 4);
      assert.equal(r.current_runtime, json('baseline').version.split('-').at(-1));
      assert.equal(r.previous_runtime, 'rf3');
      for (const run of ['terminal', 'paused']) {
        const hashes = r[run + '_content_sha256'];
        assert.deepEqual(Object.keys(hashes).sort(), ['config.json', 'events.jsonl', 'records.jsonl', 'run.sqlite', 'state.json']);
        for (const hash of Object.values(hashes)) assert.match(hash, /^[a-f0-9]{64}$/);
        assert.deepEqual(r[run + '_after_inspect_sha256'], hashes, 'RF4 ' + run + ' changed during inspection');
      }
      // The two fixtures have distinct run IDs and end with different lifecycle events.
      for (const name of ['events.jsonl', 'state.json']) {
        assert.notEqual(r.terminal_content_sha256[name], r.paused_content_sha256[name], 'Reused RF4 ' + name);
      }
      return checkList(r, policy.compatibility);
    }),
    readonly: recorded('readonly.json', r => {
      assert.deepEqual(r, {
        test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
        events: 0, network: 0, existing_file_unchanged: true, journal_unchanged: true,
        initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
        sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
        restored: { status: 'success', network: 1 },
      });
    }),
    consumer: recorded('consumer.json', report => {
      const pack = json('pack');
      assert.equal(pack.length, 1);
      const file = pack[0].filename;
      assert.equal(basename(file), file);
      assert.equal(file, 'web-collector-core-' + json('baseline').version + '.tgz');
      const bytes = readFileSync(join(dir, file));
      const evidence = checkConsumer(report, file, bytes);
      checkPack(pack);
      const [pkg] = pack;
      assert.equal(pkg.size, bytes.length);
      assert.equal(pkg.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'));
      checkLayout(report, pkg);
      const deps = report.consumerDependencies;
      const directDependencies = checkResolution(deps);
      return { ...evidence, integrity: pkg.integrity, directDependencies, dependencyDifferences: deps.differences.length,
        review: reviewConsumer(deps, 'linux-x64'), candidate: candidate(pkg) };
    }),
    browsers: recorded('browsers/browsers.json', report => {
      const evidence = verifyBrowsers(report, join(dir, 'browsers'), head, run, attempt);
      const filename = 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz';
      const pack = json('pack');
      assert.equal(pack.length, 1);
      assert.equal(pack[0].filename, filename);
      const consumer = checkBrowserConsumer(report.consumer, readFileSync(join(dir, filename)),
        { probes: evidence.probes, pkg: pack[0] });
      return { ...evidence, consumer, review: reviewConsumer(report.consumer.consumerDependencies, 'linux-x64') };
    }),
    ...(stability ? { stability: recorded('stability/stability.json', receipt => {
      const bytes = execFileSync(process.execPath, ['.github/ci/stability.mjs', '--verify', dir, head, run, attempt],
        { input: JSON.stringify(receipt), maxBuffer: 1048576 });
      return decodeJson(bytes, 'A29 replay', false);
    }) } : {}),
    windows: recorded('windows/windows.json', report => {
      const native = verifyWindows(report, dir, head, run, attempt);
      const directDependencies = checkResolution(report.consumerDependencies);
      return { ...native, directDependencies, review: reviewConsumer(report.consumerDependencies, 'win32-x64') };
    }),
    network: recorded('browsers/network.json', report =>
      verifyNetwork(report, join(dir, 'browsers'), head, run, attempt)),
    core() {
      const groups = Array.from({ length: shards }, (_, i) => 'core-' + (i + 1));
      assert.deepEqual(readdirSync(join(dir, 'shards')).sort(), groups.sort());
      const index = new Map();
      const result = checkCore(coreFiles(), i => ({
        manifest: json('shards/core-' + i + '/files'),
        tap: read('shards/core-' + i + '/results.tap'),
        cases: read('shards/core-' + i + '/cases.ndjson'),
      }), { head, run, attempt, build: buildDigest(), testsSha256: testsDigest() }, (file, entries) => {
        assert.ok(!index.has(file), file);
        index.set(file, labels(entries));
      });
      return { ...result, trace: trace(index) };
    },
  };
}
// Read a fresh Actions snapshot at evaluation and again after the upload.
// A download step cannot override its producer's result or supply its digest.
export function workflowSteps(env, stability) {
  const steps = readSteps(env);
  if (steps.core?.outcome !== 'failure' && env.CORE_OUTCOME !== 'success')
    steps.core = { outcome: env.CORE_OUTCOME };
  if (stability) steps.stability = browserStep(steps.stability, env.STABILITY_OUTCOME, env.STABILITY_SHA256);
  steps.windows = browserStep(steps.windows, env.WINDOWS_OUTCOME, env.WINDOWS_SHA256);
  Object.assign(steps, browserOutcomes(steps.browsers, env));
  return steps;
}

function stepStatus(outcome) {
  if (outcome === 'failure') return 'FAIL';
  if (outcome === 'cancelled') return 'BLOCKED';
  return outcome === 'success' ? 'PASS' : 'NOT_RUN';
}

// With no Actions snapshot (offline decisions), a validator diagnostic
// still has a distinct shape from a failed, cancelled or skipped command.
function checkRow(row, outcome) {
  const { id, status, evidence, reason } = row;
  const diagnostic = status === 'FAIL' && !stepOnly.has(id) && typeof reason === 'string';
  if (outcome !== undefined) assert.equal(diagnostic ? 'PASS' : status, outcome, 'Workflow step outcome differs: ' + id);
  if (status === 'PASS' && !stepOnly.has(id)) {
    assert.ok(evidence && typeof evidence === 'object' && !Array.isArray(evidence), 'Missing evidence: ' + id);
    if (id !== 'core') assert.match(evidence.reportSha256, /^[a-f0-9]{64}$/, id);
    assert.deepEqual(row, { id, status, evidence });
  } else if (diagnostic) {
    assert.ok(reason.length <= 300);
    assert.deepEqual(row, { id, status, reason });
  } else assert.deepEqual(row, { id, status });
}

export function checkWorkflowChecks(checks, env, stability) {
  const steps = workflowSteps(env, stability);
  assert.deepEqual(checks.map(c => c.id), checkIds(stability));
  for (const row of checks) {
    const { id, evidence } = row;
    checkRow(row, stepStatus(steps[id]?.outcome));
    if (evidence && id !== 'core') {
      assert.equal(evidence.reportSha256, steps[id].outputs?.sha256, 'Workflow step digest differs: ' + id);
    }
  }
}

export function evaluate(steps, validators, stability = false, receipt = '') {
  const checks = checkIds(stability).map(id => {
    const status = stepStatus(steps[id]?.outcome);
    if (status !== 'PASS') return { id, status };
    try {
      if (stepOnly.has(id)) return { id, status: 'PASS' };
      assert.equal(typeof validators[id], 'function', 'Missing validator: ' + id);
      return { id, status: 'PASS', evidence: validators[id](steps[id].outputs) };
    } catch (error) {
      return { id, status: 'FAIL', reason: error.message.slice(0, 300) };
    }
  });
  return summarize(checks, stability, receipt);
}

function summarize(checks, stability, receipt) {
  const aggregate = items => items.some(c => c.status === 'FAIL') ? 'FAIL'
    : items.every(c => c.status === 'PASS') ? 'PASS' : 'BLOCKED';
  const windows = checks.find(c => c.id === 'windows').status;
  const network = checks.find(c => c.id === 'network').status;
  const releaseChecks = [
    { id: 'Linux x64 locked browsers and relocated npm package',
      status: aggregate(checks.filter(c => c.id === 'browsers' || c.id === 'consumer')) },
    { id: 'A28 cloud independence audit', status: network === 'PASS'
      ? aggregate(checks.filter(c => ['network', 'browsers', 'consumer', 'inputs'].includes(c.id)))
      : network },
    { id: 'Windows x86_64 locked builds and native acceptance', status: windows === 'PASS'
      ? aggregate(checks.filter(c => ['windows', 'consumer', 'inputs'].includes(c.id)))
      : windows },
    { id: 'A29 two-hour stability on candidate', status: !stability ? 'NOT_RUN'
      : checks.find(c => c.id === 'stability').status === 'PASS'
        ? aggregate(checks.filter(c => ['stability', 'core', 'browsers', 'consumer', 'inputs'].includes(c.id)))
        : checks.find(c => c.id === 'stability').status },
    { id: 'Consumer dependencies matched reviewed archives',
      status: aggregate(checks.filter(c => ['inventory', 'consumer', 'browsers', 'windows'].includes(c.id))
        .map(c => c.id === 'inventory' || c.status !== 'PASS' ? c : { status: c.evidence?.review?.status })) },
    practiceCheck(checks, receipt),
  ];
  const proof = checks.find(row => row.id === 'core').evidence?.trace;
  const matrix = proof && coverage(proof, checks, releaseChecks);
  const pkg = checks.find(row => row.id === 'consumer').evidence?.candidate;
  releaseChecks.push({ id: 'G12 candidate, reviewed materials and final acceptance',
    status: aggregate([...checks, ...releaseChecks, { status: pkg && complete(matrix) ? 'PASS' : 'BLOCKED' }]) });
  return { ci: aggregate(checks), release: aggregate([...checks, ...releaseChecks]), checks, releaseChecks,
    ...(matrix ? { coverage: matrix } : {}),
    optional: [{ id: 'GX10 ARM64 browser qualification (P1)', status: 'NOT_RUN' }] };
}

// A consistent failure may be published as a diagnostic. An inconsistent
// report must never be published, even when the reporting step failed.
export function checkedOutcome(result, requireRelease, stability) {
  assert.equal(typeof requireRelease, 'boolean');
  assert.equal(typeof stability, 'boolean');
  if (requireRelease) assert.ok(stability);
  // evaluate() only computes the aggregate. A decision about a workflow
  // always requires its identity, including on the diagnostic path.
  const { checks, ci, release, releaseChecks, coverage: matrix, optional, ...identity } = result;
  const { head, run, attempt, event } = identity;
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(['push', 'pull_request', 'workflow_dispatch'].includes(event));
  if (stability) assert.equal(event, 'workflow_dispatch');
  assert.deepEqual(identity, { head, run, attempt, event, baseline: policy.baseline, rf4: policy.rf4, requireRelease },
    'Invalid workflow identity or mode');
  assert.deepEqual(checks.map(c => c.id), checkIds(stability), 'Unexpected CI checks');
  assert.ok(checks.every(c => ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(c.status)));
  for (const row of checks) checkRow(row);
  const receipt = receiptFrom(result);
  if (receipt) assert.equal(result.event, 'workflow_dispatch');
  const expected = summarize(checks, stability, receipt);
  assert.equal(ci, expected.ci);
  assert.equal(release, expected.release);
  assert.deepEqual(releaseChecks, expected.releaseChecks);
  assert.deepEqual(matrix, expected.coverage);
  assert.deepEqual(optional, expected.optional);
  sameCandidate(result);
  checkConsumerReviews(checks);
  return ci === 'PASS' && receipt !== 'invalid' && (!requireRelease || (release === 'PASS' && complete(matrix)));
}

export function accepts(result, requireRelease, stability = requireRelease) {
  try {
    return checkedOutcome(result, requireRelease, stability);
  } catch {
    return false;
  }
}
export function renderSummary(result) {
  const core = result.checks.find(c => c.id === 'core').evidence;
  const consumer = result.checks.find(c => c.id === 'consumer').evidence;
  const browsers = result.checks.find(c => c.id === 'browsers')?.evidence;
  const windows = result.checks.find(c => c.id === 'windows')?.evidence;
  const network = result.checks.find(c => c.id === 'network')?.evidence;
  const source = result.releaseChecks.find(c => c.id.startsWith('A07 '));
  const rows = [...result.checks, ...result.releaseChecks, ...result.optional];
  return [
    '## v0.1 · ' + result.head,
    '**CI ' + result.ci + ' · Release ' + result.release + '**', '',
    ...(result.requireRelease ? ['Strict mode requires Release PASS.', ''] : []),
    ...(source?.status === 'PASS' ? ['A07 verified 9 trials against the signed private report '
      + source.reportSha256 + '.', ''] : []),
    ...(core ? [core.pass + ' core tests passed across ' + core.files + ' files.', ''] : []),
    ...(browsers ? [browsers.pass + ' browser tests passed across ' + browsers.files + ' files. '
      + 'Chromium ' + browsers.probes.chromium.version + ', Camoufox ' + browsers.probes.camoufox.version
      + '. Relocated package including browser checks: ' + browsers.consumer.checks + ' passed. '
      + 'Review `browsers/browsers.json` for its dependency inventory.', ''] : []),
    ...(consumer ? [consumer.checks + ' package checks passed. ' + consumer.directDependencies
      + ' direct dependencies match the source lock. Consumer dependency differences from source lock: '
      + consumer.dependencyDifferences + '. Review `consumer.json` before release.', ''] : []),
    ...(windows ? ['Windows x64 ' + windows.host.release + ', ' + windows.cases
      + ' native cases across three backends. Package SHA-256 ' + windows.inputs.packageSha256, ''] : []),
    ...(network ? ['A28 verified 12 fixture pages, ' + network.samples + ' process samples and '
      + network.packets + ' loopback packets. No off-loopback packets during the isolated workload.', ''] : []),
    '| Check | Status |', '| --- | --- |',
    ...rows.map(c => '| ' + c.id + ' | ' + c.status + ' |'), '',
    'Browser, authorized-source and platform evidence must match this candidate.', '',
    ...(result.coverage ? ['### Requirements and acceptance', '',
      ...Object.values(result.coverage).map(group => Object.entries(group).map(([id, state]) => id + ' ' + state).join(' · ')), '',
      'See the core trace in result.json for requirements, source files, test names and evidence dependencies.', ''] : [])
  ].join('\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = 'artifacts/ci';
  mkdirSync(dir, { recursive: true });
  const { REQUIRE_RELEASE, GITHUB_SHA: head, GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt } = process.env;
  assert.ok(['true', 'false'].includes(REQUIRE_RELEASE), 'Expected explicit release mode');
  const stability = REQUIRE_RELEASE === 'true' || process.env.INCLUDE_STABILITY === 'true';
  const steps = workflowSteps(process.env, stability);
  const result = {
    head, run, attempt, event: process.env.GITHUB_EVENT_NAME, baseline: policy.baseline,
    rf4: policy.rf4, requireRelease: REQUIRE_RELEASE === 'true',
    ...evaluate(steps, verify(dir, head, run, attempt, stability), stability, process.env.A07_RECEIPT),
  };
  // Never emit an upload receipt for an inconsistent decision. A completed
  // failure still returns false and writes its verified diagnostics below.
  const accepted = checkedOutcome(result, result.requireRelease, stability);
  const json = JSON.stringify(result, null, 2) + '\n';
  const digest = sha(json);
  const context = reportContext(process.env, digest);
  const markdown = renderSummary(result);
  writeFileSync(join(dir, 'result.json'), json);
  writeFileSync(join(dir, 'summary.md'), markdown);
  console.log(markdown);
  for (const row of result.checks) if (row.reason) console.error(row.id, row.reason);
  // A completed FAIL or BLOCKED report is useful evidence too. A crash before
  // both writes must never authorize publication of an existing summary.
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, 'context=' + context + '\nsha256=' + digest + '\n');
  if (!accepted) process.exitCode = 1;
}
