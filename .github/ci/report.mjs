import { readSteps, reportContext } from './workflow-receipt.mjs';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { consumerReport } from '../../scripts/dependency-inventory.mjs';
import { consumerInventory, consumerPins, consumerPlatforms, platformOmissions, resolutionContext,
  verifyResolution } from '../../scripts/consumer-resolution.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { buildDigest, buildFiles, coreFiles, sha, shards, testsDigest } from './core.mjs';
import { checkCore, checkCount, checkNames, checkTopLevelTests, decodeText, totals, withEvidenceFiles } from './evidence.mjs';
import { verifyBrowsers } from './browsers.mjs';
import { checkInstallation } from './consumer-report.mjs';
import { verifyWindows } from './native-report.mjs';
import { checkSessionEvidence } from './rf4-session.mjs';
import { baselineInputs } from './baseline.mjs';
import { checkInstalledNotices, checkNotices, noticesByIntegrity, readConsumerCatalog, sourceNotices }
  from '../../scripts/dependency-notices.mjs';
import { candidate, checkoutCandidate } from './candidate.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';
import { labels, trace, coverage, complete, a28Status } from './trace.mjs';
import { checkNetworkEvidence, decodeNetwork, verifyNetwork } from './network.mjs';
import { readReceipt } from './stability-archive.mjs';
import { checkBaselineMetadata, checkParts, checkReadonly, checkSchemas, sameCandidate as checkPassingEvidence } from './summary-evidence.mjs';
import policy from './pr21.json' with { type: 'json' };

const required = ['checkout', 'node', 'python', 'environment', 'rules', 'baseline', 'build',
  'schemas', 'inventory', 'rf4', 'architecture', 'compatibility', 'readonly', 'consumer', 'core', 'browsers', 'network', 'windows', 'inputs'];
const checkIds = stability => stability ? [...required, 'stability'] : required;
const stepOnly = new Set(['checkout', 'node', 'python', 'environment', 'build', 'rf4', 'inputs']);
export const requiresEvidence = id => !stepOnly.has(id);

function checkList(report, names) {
  assert.equal(report.status, 'PASS');
  return checkNames(report.checks, names);
}

function checkPackage(report, filename, bytes, browser = false) {
  const evidence = checkInstallation(report, filename, browser);
  assert.equal(report.sha256, sha(bytes), 'Consumer tested a different tarball');
  return evidence;
}

export function checkConsumer(report, filename, bytes) {
  // The browser job also runs every ordinary check. Its report cannot prove
  // that a fresh install works without an explicit browser manifest.
  assert.ok(!Object.hasOwn(report, 'browserProbes') &&
    !policy.browserConsumer.some(name => report.checks.includes(name)), 'Unexpected browser evidence in non-browser report');
  return checkPackage(report, filename, bytes);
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

export function checkBrowserConsumer(report, bytes, { probes, pkg, built, platform = 'linux-x64' }) {
  const evidence = checkPackage(report, pkg.filename, bytes, true);
  checkLayout(report, pkg, built);
  assert.ok(probes);
  assert.deepEqual(report.browserProbes, probes, 'Installed CLI and SDK probes differ');
  const { directDependencies, review } = reviewResolution(report.consumerDependencies, platform);
  return { ...evidence, directDependencies, dependencyDifferences: review.differences, review };
}

// A skipped download after a completed job means the evidence is unavailable.
// Only the producer can attest that the workload did not run.
export function browserStep(download, job, sha256) {
  if (download?.outcome === 'failure') return { outcome: 'failure' };
  if (job === 'skipped' || job === 'cancelled') return { outcome: job };
  if (job !== 'success') return { outcome: 'failure' };
  if (download?.outcome === 'skipped' || download?.outcome === 'cancelled') return { outcome: 'cancelled' };
  if (download?.outcome !== 'success') return { outcome: 'failure' };
  return { outcome: 'success', outputs: { sha256 } };
}

export function windowsOutcome(download, { WINDOWS_OUTCOME: job, WINDOWS_SHA256: sha256 }) {
  return browserStep(download, job, sha256);
}

// The regression and audit run sequentially in a shared job. Failure of
// one must not turn a skipped sibling into an observed test failure.
export function browserOutcomes(download, env) {
  const { BROWSER_OUTCOME: job, REGRESSION_OUTCOME: test, NETWORK_OUTCOME: audit } = env;
  const step = (outcome, pin) => {
    if (outcome === 'skipped' || outcome === 'cancelled') return { outcome };
    if (outcome === 'failure') return { outcome: 'failure' };
    // A skipped or unidentified job cannot have completed a command.
    if (outcome === 'success' && !['success', 'cancelled', 'failure'].includes(job))
      return { outcome: 'failure' };
    if (job !== 'success' && outcome === 'success' && [test, audit].includes('failure'))
      return { outcome: 'cancelled' }; // failed sibling, no verified download
    if (job === 'success' && outcome !== 'success') return { outcome: 'failure' };
    return browserStep(download, job, pin);
  };
  const browsers = step(test, env.BROWSER_SHA256);
  // The audit consumes the regression report. Check the original claims
  // before a missing download can mask a contradictory success.
  const network = audit === 'success' && test !== 'success'
    ? { outcome: 'failure' } : step(audit, env.NETWORK_SHA256);
  // Installation can fail before either command starts. Keep the failed
  // browser job visible without claiming that a skipped audit ran.
  if (job === 'failure' && network.outcome !== 'failure') return { browsers: { outcome: 'failure' }, network };
  return { browsers, network };
}

export function checkInventory(r) {
  assert.deepEqual(Object.keys(r).sort(), ['version', 'status', 'platform', 'architecture', 'lock_sha256',
    'browser_lock_sha256', 'external_browser_artifacts', 'dependency_count', 'installed', 'declarations',
    'explicit_review', 'redistribution_clearance', 'packages'].sort(), 'Unexpected dependency inventory fields');
  assert.equal(r.status, 'INVENTORY_VERIFIED');
  assert.equal(r.version, JSON.parse(readFileSync('package.json')).version);
  const source = readFileSync('package-lock.json');
  const archive = sourceNotices(source);
  assert.equal(r.lock_sha256, archive.lock_sha256);
  assert.equal(r.platform, 'linux');
  assert.ok(['x64', 'arm64'].includes(r.architecture));
  const lock = JSON.parse(source).packages;
  const browsers = readFileSync('browsers.lock.json');
  const builds = JSON.parse(browsers).builds;
  assert.equal(r.browser_lock_sha256, sha(browsers));
  assert.deepEqual(r.external_browser_artifacts, Object.entries(builds)
    .map(([name, build]) => ({ name, version: build.version, sha256: build.archive_sha256 })));
  assert.equal(r.redistribution_clearance, 'NOT_ASSESSED');
  assert.equal(r.dependency_count, r.packages.length);
  assert.deepEqual(r.packages.map(p => p.path).sort(), Object.keys(lock).filter(Boolean).sort());
  const licenses = {};
  const omitted = platformOmissions(new Map(Object.entries(lock)), r.platform + '-' + r.architecture);
  for (const p of r.packages) {
    assert.deepEqual(Object.keys(p).sort(), ['installed', 'license', 'notices', 'path', 'version'],
      'Unexpected dependency package fields');
    assert.equal(p.version, lock[p.path].version);
    assert.equal(p.license, lock[p.path].license);
    assert.equal(typeof p.installed, 'boolean');
    assert.ok(p.installed || lock[p.path].optional === true);
    assert.equal(p.installed, !omitted.has(p.path));
    checkNotices(p.notices);
    assert.deepEqual(p.notices, p.installed ? archive.packages[p.path] : [], p.path);
    licenses[p.license] = (licenses[p.license] ?? 0) + 1;
  }
  assert.ok(r.packages.some(p => p.notices.length), 'Missing all installed licence files');
  assert.deepEqual(r.declarations, licenses);
  assert.deepEqual(r.explicit_review, r.packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p => p.path));
  assert.equal(r.installed, r.packages.filter(p => p.installed).length);
}

export function checkResolution(deps, platform, context = consumerCatalog()) {
  return verifyResolution(deps, platform, context);
}

const consumerNotices = 'docs/evidence/v01-consumer-notices.json';

function consumerCatalog() {
  const context = readConsumerCatalog();
  return { ...context, ...resolutionContext(context.lock, context.catalog) };
}

// A new resolution blocks release. Retain its delta so the summary can
// independently reconstruct the tree and verify the diagnostic counts.
function reviewResolution(deps, platform, context = consumerCatalog()) {
  assert.ok(consumerPlatforms.includes(platform));
  const directDependencies = checkResolution(deps, platform, context);
  const { catalog, checkedAgainst } = context;
  const { sourceOnly, differences, omitted } = deps;
  const same = isDeepStrictEqual(catalog.sourceOnly, sourceOnly) && isDeepStrictEqual(catalog.differences, differences);
  const review = { status: same ? 'PASS' : 'BLOCKED', platform, checkedAgainst, installed: deps.installed,
    tree: deps.sha256, differences: differences.length };
  if (!same) review.delta = { sourceOnly, differences, omitted };
  return { directDependencies, review };
}

export function reviewConsumer(deps, platform, observed, previous = new Map()) {
  assert.equal(observed?.platform, platform, 'Consumer notice platform');
  assert.deepEqual(Object.keys(observed).sort(), ['packages', 'platform']);
  const notices = observed.packages;
  const context = consumerCatalog();
  const { review } = reviewResolution(deps, platform, context);
  const rows = consumerInventory(deps, context.lock);
  const known = noticesByIntegrity(context);
  const noticeFiles = checkInstalledNotices(rows, notices, known, previous);
  // One unknown archive's count can be recovered from the total. For a
  // mixture retain the count per archive, independent of installation path.
  const counts = new Map();
  for (const { installed, integrity, path } of rows) {
    if (installed && !known.has(integrity)) counts.set(integrity, notices[path].length);
  }
  if (counts.size > 1) review.unreviewedNoticeCounts = Object.fromEntries(counts);
  return { ...review, noticeFiles };
}

// An approved tree comes from the pinned catalogue. A blocked tree must
// supply a canonical, independently replayable delta against the same lock.
function checkConsumerReviews(checks) {
  const inventory = checks.find(c => c.id === 'inventory' && c.status === 'PASS')?.evidence;
  if (inventory) {
    const pins = new Map(Object.entries(JSON.parse(readFileSync('package-lock.json')).packages));
    assert.equal(inventory.redistribution_clearance, 'NOT_ASSESSED');
    assert.equal(inventory.installed, pins.size - 1 - platformOmissions(pins, 'linux-x64').size);
  }
  const jobs = checks.filter(c => c.status === 'PASS' && ['consumer', 'browsers', 'windows'].includes(c.id));
  if (!jobs.length) return;
  const context = consumerCatalog();
  const { catalog, lock, checkedAgainst, known } = context;
  const approved = consumerPins(catalog, lock);
  const filesByIntegrity = noticesByIntegrity(context);
  const unreviewedCounts = new Map();
  const resolutions = new Map();
  for (const { id, evidence } of jobs) {
    const platform = id === 'windows' ? 'win32-x64' : 'linux-x64';
    const omitted = [...platformOmissions(approved, platform, known, lock)];
    const delta = evidence.review.delta ?? { ...catalog, omitted };
    const rows = consumerInventory(delta, lock);
    const deps = consumerReport(rows, lock);
    const { directDependencies, review } = reviewResolution(deps, platform, context);
    // For a new archive the summary lacks its platform declarations. Two
    // installs of the same complete resolution on the same host class still
    // have to agree on which optional packages those declarations exclude.
    const previous = resolutions.get(platform);
    if (previous && isDeepStrictEqual(previous.sourceOnly, deps.sourceOnly) &&
        isDeepStrictEqual(previous.differences, deps.differences)) {
      assert.deepEqual(deps.omitted, previous.omitted, 'Conflicting consumer omissions on ' + platform);
    }
    resolutions.set(platform, deps);
    const { noticeFiles } = evidence.review;
    assert.ok(Number.isSafeInteger(noticeFiles) && noticeFiles >= 0);
    let remaining = noticeFiles;
    const copies = new Map();
    for (const { installed, integrity } of rows) {
      if (!installed) continue;
      const files = filesByIntegrity.get(integrity);
      if (files === undefined) copies.set(integrity, (copies.get(integrity) ?? 0) + 1);
      else remaining -= files.length;
    }
    const message = id + ' consumer notice count';
    if (copies.size) assert.equal(review.status, 'BLOCKED', message);
    if (copies.size > 1) review.unreviewedNoticeCounts = {};
    for (const [integrity, n] of copies) {
      const count = copies.size === 1 ? remaining / n : evidence.review.unreviewedNoticeCounts?.[integrity];
      assert.ok(Number.isSafeInteger(count) && count >= 0 && count * n <= remaining, message);
      if (unreviewedCounts.has(integrity)) assert.equal(count, unreviewedCounts.get(integrity), message);
      else unreviewedCounts.set(integrity, count);
      if (copies.size > 1) review.unreviewedNoticeCounts[integrity] = count;
      remaining -= count * n;
    }
    assert.equal(remaining, 0, message);
    assert.deepEqual(evidence.review, { ...review, noticeFiles }, id + ' consumer review');
    const install = id === 'browsers' ? evidence.consumer : evidence;
    assert.equal(install.directDependencies, directDependencies, id + ' direct dependencies');
    if (id !== 'windows') assert.equal(install.dependencyDifferences, review.differences);
    if (id === 'consumer') {
      assert.equal(evidence.candidate.lock, catalog.lock_sha256);
      assert.equal(evidence.candidate.hashes[consumerNotices], checkedAgainst);
    }
  }
}

// RF4 has two fixed producers. Do not drop failure flags or count extra
// labels when reducing their reports to the number of successful checks.
function rf4Checks(r, names, fields) {
  const result = checkList(r, names);
  assert.equal(result.checks, names.length, 'Unexpected RF4 check');
  assert.deepEqual(Object.keys(r).sort(), ['status', 'checks', ...fields].sort(), 'Unexpected RF4 report fields');
  return result;
}

export function checkArchitecture(r, files) {
  const result = rf4Checks(r, policy.architecture, ['baseline', 'schemas', 'unchanged_test_files',
    'revised_test_files', 'modules', 'declarations', 'adapters', 'cycles', 'limits']);
  assert.equal(r.baseline, policy.rf4);
  assert.equal(r.schemas, policy.schemas);
  assert.equal(r.unchanged_test_files, policy.rf4TestFiles - policy.rf4Revisions.length);
  assert.ok(Array.isArray(r.revised_test_files));
  assert.deepEqual([...r.revised_test_files].sort(), policy.rf4Revisions);
  assert.equal(r.limits, 'Static calls and literal imports only. Runtime compatibility requires separate executable tests.');
  const schema = 'schemas/event.schema.json';
  const versions = bytes => decodeJson(bytes, schema, false).oneOf[0].properties.data.properties.adapter_version.enum;
  const prior = versions(execFileSync('git', ['show', policy.rf4 + ':' + schema]));
  assert.ok(Array.isArray(r.adapters) && r.adapters.length);
  assert.deepEqual([...prior, ...r.adapters], versions(readFileSync(schema)), 'RF4 adapter versions differ');

  // Diagnostics must still load when npm ci failed and TypeScript is absent.
  const { sourceModules } = createRequire(import.meta.url)('../../scripts/architecture.mjs');
  const { graph, cycles } = sourceModules(process.cwd());
  assert.deepEqual(r.cycles, cycles, 'Source cycles differ from the checkout');
  assert.ok(cycles.every(edge => policy.rf4Cycles.includes(edge)), 'New source cycles since RF4');
  const stems = [...graph.keys()].map(file => file.replace(/^src\//, 'dist/').replace(/\.ts$/, ''));
  assert.ok(stems.length > 0 && r.modules === stems.length && r.declarations === stems.length);
  for (const ext of ['.js', '.d.ts']) {
    assert.deepEqual(files.filter(file => file.endsWith(ext)).sort(), stems.map(path => path + ext).sort(),
      'RF4 compiled paths differ from source');
  }
  return result;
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

export function verify(dir, head, run, attempt, stability = false, group = check => withEvidenceFiles(dir, check)) {
  const observedNotices = new Map();
  function recordedWindows(validate) {
    return outputs => {
      try {
        return recorded('windows/windows.json', (report, get) => {
          // windows.mjs emits one JSON.stringify line. Reject aliases such as
          // 1.8e3 for a duration even when the archive digest was recomputed.
          assert.equal(sha(JSON.stringify(report) + '\n'), outputs.sha256);
          return validate(report, get);
        })(outputs);
      } catch {
        // Assertion diffs and JSON errors can quote unverified receipt data.
        throw new Error('Invalid Windows native evidence');
      }
    };
  }
  // All numbers in the supporting baseline, pack and shard files are counts or sizes.
  const json = (get, name) => decodeJson(get(name + '.json'), name, false, checkCount);
  // Each successful installation must stand on its own in a partial report.
  // Read both files again even if another validator already checked them.
  const packedBuild = get => {
    const pack = json(get, 'pack');
    assert.equal(pack.length, 1);
    const [pkg] = pack;
    const file = pkg.filename;
    assert.equal(basename(file), file);
    assert.equal(file, 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz');
    const bytes = get(file);
    assert.equal(pkg.size, bytes.length, 'Package size mismatch');
    assert.equal(pkg.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'), 'Package integrity mismatch');
    checkPack(pack);
    return { pkg, bytes };
  };
  const shard = (get, i) => {
    const base = 'shards/core-' + i + '/';
    const manifest = json(get, base + 'files');
    // checkCore verifies the values. Only accept the CI producer's fields
    // here, before projection drops any contradictory local or failure flags.
    assert.deepEqual(Object.keys(manifest).sort(),
      ['attempt', 'build', 'files', 'hashes', 'head', 'index', 'node', 'run', 'testsSha256'],
      'Unexpected shard manifest fields in ' + base);
    assert.deepEqual(Object.keys(manifest.hashes).sort(), ['cases', 'tap'], 'Unexpected shard manifest hashes in ' + base);
    return { manifest, tap: decodeText(get(base + 'results.tap')), cases: decodeText(get(base + 'cases.ndjson')) };
  };
  const recordedBytes = (file, readBytes, validate) => outputs => {
    const bytes = readBytes();
    const reportSha256 = sha(bytes);
    assert.equal(outputs?.sha256, reportSha256, 'Missing or mismatched step output: ' + file);
    return { ...validate(bytes, reportSha256), reportSha256 };
  };
  const recorded = (file, validate, decode = bytes =>
    file.endsWith('.json') ? decodeJson(bytes, file, false) : decodeText(bytes)) =>
    outputs => group(get =>
      recordedBytes(file, () => get(file), (bytes, hash) => validate(decode(bytes), get, hash))(outputs));
  const network = recorded('browsers/network.json', (report, get) =>
    verifyNetwork(report, get('browsers/browsers.json'), head, run, attempt), decodeNetwork);
  return {
    rules: recorded('report-tests.tap', tap => {
      const results = [];
      const counts = totals(tap, results);
      assert.ok(counts.tests >= policy.rules.length, 'Missing CI tests');
      checkTopLevelTests(results, policy.rules);
      return counts;
    }),
    baseline: recorded('baseline.json', (info, get, reportSha256) => {
      assert.match(head, /^[a-f0-9]{40}$/);
      assert.equal(info.head, head);
      checkBaselineMetadata(info, reportSha256);
      const { checkedAt, python, npm, platform, arch, ...inputs } = info;
      assert.equal(new Date(checkedAt).toISOString(), checkedAt);
      assert.equal(info.node, 'v' + readFileSync('.nvmrc', 'utf8').trim());
      assert.match(python, /^Python 3\.11\.\d+$/);
      assert.match(npm, /^\d+\.\d+\.\d+$/);
      assert.equal(platform, 'linux');
      assert.equal(arch, 'x64');
      assert.deepEqual(inputs, baselineInputs(), 'Baseline differs from the checked-out commit');
      return info;
    }, bytes => decodeJson(bytes, 'baseline.json', false, checkCount)),
    schemas: recorded('schemas.txt', (text, get) => {
      assert.equal(text.replace(/\r?\n$/, ''), 'Schemas verified: ' + policy.schemas);
      return checkSchemas(json(get, 'baseline'));
    }),
    inventory: recorded('dependencies.json', (r, get) => {
      assert.equal(r.status, 'INVENTORY_VERIFIED');
      assert.equal(r.lock_sha256, sha(readFileSync('package-lock.json')));
      assert.equal(r.version, json(get, 'baseline').version);
      assert.equal(r.platform, 'linux');
      assert.equal(r.architecture, 'x64');
      checkInventory(r);
      return { installed: r.installed, redistribution_clearance: r.redistribution_clearance };
    }, bytes => decodeJson(bytes, 'dependencies.json', false, checkCount)),
    architecture: recorded('architecture.json', r => checkArchitecture(r, buildFiles()), bytes => decodeJson(bytes, 'architecture.json', false, checkCount)),
    compatibility: recorded('compatibility.json', (r, get) => {
      checkSessionEvidence(r.sessions, r.previous_runtime, r.current_runtime);
      const result = rf4Checks(r, policy.compatibility, ['sessions', 'previous_commit', 'journal_format', 'current_runtime',
        'previous_runtime', 'terminal_content_sha256', 'terminal_after_inspect_sha256',
        'paused_content_sha256', 'paused_after_inspect_sha256']);
      assert.equal(r.previous_commit, policy.rf4);
      assert.equal(r.journal_format, 4);
      const { version } = JSON.parse(readFileSync('package.json'));
      assert.equal(json(get, 'baseline').version, version);
      assert.equal(r.current_runtime, version.split('-').at(-1));
      assert.equal(r.previous_runtime, 'rf3');
      for (const run of ['terminal', 'paused']) {
        const hashes = r[run + '_content_sha256'];
        assert.deepEqual(Object.keys(hashes).sort(), ['config.json', 'events.jsonl', 'records.jsonl', 'run.sqlite', 'state.json']);
        for (const hash of Object.values(hashes)) assert.match(hash, /^[a-f0-9]{64}$/);
        assert.deepEqual(r[run + '_after_inspect_sha256'], hashes, 'RF4 ' + run + ' changed during inspection');
      }
      // Identical frozen requests, distinct run IDs in each journal and its projections.
      assert.equal(r.terminal_content_sha256['config.json'], r.paused_content_sha256['config.json'],
        'RF4 fixtures used different configurations');
      for (const name of ['events.jsonl', 'state.json', 'records.jsonl', 'run.sqlite']) {
        assert.notEqual(r.terminal_content_sha256[name], r.paused_content_sha256[name], 'Reused RF4 ' + name);
      }
      return result;
    }, bytes => decodeJson(bytes, 'compatibility.json', false, checkCount)),
    readonly: recorded('readonly.json', (record, get, hash) => checkReadonly(hash, record),
      bytes => decodeJson(bytes, 'readonly.json', false, checkCount)),
    consumer: recorded('consumer.json', (report, get) => {
      const { pkg, bytes } = packedBuild(get);
      assert.equal(pkg.version, json(get, 'baseline').version);
      const evidence = checkConsumer(report, pkg.filename, bytes);
      checkLayout(report, pkg);
      const deps = report.consumerDependencies;
      const directDependencies = checkResolution(deps);
      const materials = candidate(pkg);
      return { ...evidence, integrity: pkg.integrity, directDependencies, dependencyDifferences: deps.differences.length,
        review: reviewConsumer(deps, 'linux-x64', report.consumerNotices, observedNotices), candidate: materials };
    }, bytes => decodeJson(bytes, 'consumer.json', false, checkCount)),
    browsers: recorded('browsers/browsers.json', (report, get) => {
      const evidence = verifyBrowsers(report, file => get('browsers/' + file), head, run, attempt);
      const { pkg, bytes } = packedBuild(get);
      const { review: dependencyReview, ...consumer } = checkBrowserConsumer(report.consumer, bytes,
        { probes: evidence.probes, pkg });
      return { ...evidence, consumer, review: reviewConsumer(report.consumer.consumerDependencies, 'linux-x64',
        report.consumer.consumerNotices, observedNotices) };
    }, bytes => decodeJson(bytes, 'browsers.json', false, checkCount)),
    ...(stability ? { stability: outputs => group(get => recordedBytes('stability/stability.json', () => {
      const bytes = get('stability/stability.json');
      assert.deepEqual(bytes, readReceipt(dir));
      return bytes;
    }, input => {
      // The A29 worker has its own file descriptors. Bind the bytes it
      // verified to the files retained by the parent through aggregation.
      const raw = readdirSync(join(dir, 'stability/raw'));
      const hashes = Object.fromEntries(raw.map(name => [name, sha(get('stability/raw/' + name))]));
      const filename = 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz';
      const packageSha256 = sha(get(filename));
      const bytes = execFileSync(process.execPath, ['.github/ci/stability.mjs', '--verify', dir, head, run, attempt],
        { input, maxBuffer: 1048576, stdio: ['pipe', 'pipe', 'ignore'] });
      const result = decodeJson(bytes, 'A29 replay', false);
      assert.deepEqual(result.hashes, hashes, 'A29 worker verified different files');
      assert.equal(result.inputs.packageSha256, packageSha256, 'A29 worker verified a different package');
      return result;
    })(outputs)) } : {}),
    windows: recordedWindows((report, get) => {
      const native = verifyWindows(report, get, head, run, attempt);
      const directDependencies = checkResolution(report.consumerDependencies);
      return { ...native, directDependencies, review: reviewConsumer(report.consumerDependencies, 'win32-x64',
        report.consumerNotices, observedNotices) };
    }),
    network(outputs) {
      try {
        const proof = network(outputs);
        assert.equal(proof.inputs.browserReport, outputs.browserSha256);
        return proof;
      } catch {
        // Do not copy parser excerpts or assertion diffs into public diagnostics.
        throw new Error('A28 network evidence is missing, malformed or inconsistent with the job');
      }
    },
    core: () => group(get => {
      const groups = Array.from({ length: shards }, (_, i) => 'core-' + (i + 1));
      assert.deepEqual(readdirSync(join(dir, 'shards')).sort(), groups.sort());
      const index = new Map();
      const result = checkCore(coreFiles(), i => shard(get, i), { head, run, attempt, build: buildDigest(), testsSha256: testsDigest() }, (file, entries) => {
        assert.ok(!index.has(file), file);
        index.set(file, labels(entries));
      });
      const evidence = { ...result, trace: trace(index) };
      checkParts(evidence, attempt);
      return evidence;
    }),
  };
}
// Read a fresh Actions snapshot at evaluation and again after the upload.
// A download step cannot override its producer's result or supply its digest.
export function workflowSteps(env, stability) {
  const steps = readSteps(env);
  steps.core = browserStep(steps.core, env.CORE_OUTCOME);
  if (stability) steps.stability = browserStep(steps.stability, env.STABILITY_OUTCOME, env.STABILITY_SHA256);
  steps.windows = windowsOutcome(steps.windows, env);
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
    assert.deepEqual(row, { id, status, reason: failureReason(id) }, 'Unexpected failure evidence: ' + id);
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

// Parser excerpts and assertion diffs may contain raw input. Only the
// workflow's fixed check identifiers can contribute to public diagnostics.
function failureReason(id) {
  if (id === 'windows') return 'Invalid Windows native evidence';
  if (id === 'network') return 'A28 network evidence is missing, malformed or inconsistent with the job';
  if (id === 'browsers') return 'Browser evidence is missing, malformed or inconsistent with the job';
  if (id === 'stability') return 'A29 evidence is missing, malformed or inconsistent with the job';
  return 'Invalid ' + id + ' evidence';
}

// A28 also needs the independently pinned browser report, even when
// replaying a rejected validator that kept no evidence in the summary.
export function validatorOutputs(steps, id) {
  const outputs = steps[id]?.outputs;
  return id === 'network' ? { ...outputs, browserSha256: steps.browsers?.outputs?.sha256 } : outputs;
}

export function evaluate(steps, validators, stability = false, receipt = '') {
  const checks = checkIds(stability).map(id => {
    const status = stepStatus(steps[id]?.outcome);
    if (status !== 'PASS') return { id, status };
    try {
      if (!requiresEvidence(id)) return { id, status: 'PASS' };
      assert.equal(typeof validators[id], 'function', 'Missing validator: ' + id);
      const evidence = validators[id](validatorOutputs(steps, id));
      return { id, status: 'PASS', evidence };
    } catch {
      return { id, status: 'FAIL', reason: failureReason(id) };
    }
  });
  return summarize(checks, stability, receipt);
}

function summarize(checks, stability, receipt) {
  const aggregate = items => items.some(c => c.status === 'FAIL') ? 'FAIL'
    : items.every(c => c.status === 'PASS') ? 'PASS' : 'BLOCKED';
  const windows = checks.find(c => c.id === 'windows').status;
  const releaseChecks = [
    { id: 'Linux x64 locked browsers and relocated npm package',
      status: aggregate(checks.filter(c => c.id === 'browsers' || c.id === 'consumer')) },
    { id: 'A28 cloud independence audit', status: a28Status(checks) },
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
function checkCandidateInputs(inputs, head, run, core, consumer) {
  assert.equal(inputs.head, head);
  assert.equal(inputs.run, run);
  assert.equal(inputs.dependencies, consumer.candidate.lock);
  assert.equal(inputs.build, core.build);
  assert.equal(inputs.tests, core.testsSha256);
  assert.equal(inputs.packageSha256, consumer.sha256);
}

// Reconcile the independently reported inputs in a successful workflow.
// Raw artifact validation remains the responsibility of verify() and replay().
function sameCandidate({ head, run, attempt, checks }) {
  const evidence = Object.fromEntries(checks.map(c => [c.id, c.evidence]));
  const { baseline, consumer, core, browsers, windows, stability } = evidence;
  for (const { id, evidence: row } of checks)
    if (requiresEvidence(id) && id !== 'core') assert.match(row.reportSha256, /^[a-f0-9]{64}$/, id);
  assert.equal(baseline.head, head);
  const dependencies = baseline.sha256['package-lock.json'];
  for (const hash of [dependencies, core.build, core.testsSha256, consumer.sha256])
    assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(consumer.candidate.lock, dependencies);
  assert.equal(baseline.testsSha256, core.testsSha256);
  // A29 must run on this attempt. Native jobs can be reused in the same run.
  for (const job of [browsers, windows]) {
    assert.match(job.attempt, /^[1-9]\d*$/);
    assert.ok(BigInt(job.attempt) <= BigInt(attempt));
  }
  if (stability) assert.equal(stability.attempt, attempt);
  checkCandidateInputs(windows.inputs, head, run, core, consumer);
  if (stability) checkCandidateInputs(stability.inputs, head, run, core, consumer);
}

function checkEvidenceStatus(checks) {
  for (const { id, status, evidence } of checks) {
    if (status !== 'PASS' || !requiresEvidence(id))
      assert.ok(evidence === undefined, 'Unexpected ' + (id === 'network' ? 'A28' : id) + ' evidence');
  }
}

function networkSummary({ checks, head, run, attempt }) {
  const { status, evidence } = checks.find(c => c.id === 'network');
  if (status !== 'PASS') return;
  checkNetworkEvidence(evidence, attempt);
  // A failed prerequisite can suppress the A28 headline. It does not
  // invalidate the identity checks on the measurements we still show.
  const { inputs } = evidence;
  assert.equal(inputs.head, head);
  assert.equal(inputs.run, run);
  const baseline = checks.find(c => c.id === 'baseline');
  if (baseline.status === 'PASS') {
    assert.equal(inputs.head, baseline.evidence.head);
    assert.equal(inputs.node, baseline.evidence.node);
    assert.equal(inputs.tests, baseline.evidence.testsSha256);
    assert.equal(inputs.lock, baseline.evidence.sha256['browsers.lock.json']);
    assert.equal(inputs.dependencies, baseline.evidence.sha256['package-lock.json']);
  }
  const browsers = checks.find(c => c.id === 'browsers');
  if (browsers.status === 'PASS') {
    assert.equal(inputs.browserReport, browsers.evidence.reportSha256);
    assert.equal(inputs.attempt, browsers.evidence.attempt);
    assert.equal(inputs.lock, browsers.evidence.lock);
    assert.equal(inputs.build, browsers.evidence.build);
    assert.equal(inputs.tests, browsers.evidence.testsSha256);
    assert.equal(inputs.packageSha256, browsers.evidence.consumer.sha256);
  }
  const core = checks.find(c => c.id === 'core');
  if (core.status === 'PASS') {
    assert.equal(inputs.build, core.evidence.build);
    assert.equal(inputs.tests, core.evidence.testsSha256);
  }
  const consumer = checks.find(c => c.id === 'consumer');
  if (consumer.status === 'PASS') {
    assert.equal(inputs.dependencies, consumer.evidence.candidate.lock);
    assert.equal(inputs.packageSha256, consumer.evidence.sha256);
  }
  if (a28Status(checks) !== 'PASS') return;
  assert.ok(core.evidence.trace);
  return evidence;
}

// A failed or skipped step cannot contribute data to a successful summary
// line. A validation error can include a short reason instead of evidence.
function checkStep(row) {
  const { id, status, evidence, reason } = row;
  if (status === 'PASS' && !stepOnly.has(id)) {
    assert.ok(evidence && typeof evidence === 'object' && !Array.isArray(evidence), 'Missing evidence: ' + id);
    assert.deepEqual(row, { id, status, evidence }, 'Unexpected success fields: ' + id);
  } else if (status === 'FAIL' && !stepOnly.has(id) && typeof reason === 'string') {
    assert.deepEqual(row, { id, status, reason: failureReason(id) }, 'Unexpected failure evidence: ' + id);
  } else {
    assert.deepEqual(row, { id, status }, 'Unexpected step evidence: ' + id);
  }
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
  checkEvidenceStatus(checks);
  checks.forEach(checkStep);
  for (const row of checks) checkRow(row);
  const receipt = receiptFrom(result);
  if (receipt) assert.equal(result.event, 'workflow_dispatch');
  if (receipt && receipt !== 'invalid') {
    assert.equal(checks.find(c => c.id === 'baseline').evidence?.head, result.head,
      'A07 receipt belongs to a different workflow commit');
  }
  const expected = summarize(checks, stability, receipt);
  assert.equal(ci, expected.ci);
  assert.equal(release, expected.release);
  assert.deepEqual(releaseChecks, expected.releaseChecks);
  assert.deepEqual(matrix, expected.coverage);
  assert.deepEqual(optional, expected.optional);
  {
    const core = checks.find(row => row.id === 'core');
    assert.equal(Boolean(core.evidence?.trace), core.status === 'PASS', 'Unexpected or missing core trace');
    networkSummary(result);
    const consumer = checks.find(row => row.id === 'consumer');
    if (consumer.status === 'PASS')
      assert.deepEqual(consumer.evidence.candidate, checkoutCandidate(), 'Candidate differs from the checkout');
    checkConsumerReviews(checks);
    if (ci === 'PASS') sameCandidate(result);
  }
  checkPassingEvidence(result);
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
  checkEvidenceStatus(result.checks);
  const core = result.checks.find(c => c.id === 'core').evidence;
  const consumer = result.checks.find(c => c.id === 'consumer').evidence;
  const browsers = result.checks.find(c => c.id === 'browsers')?.evidence;
  const windows = result.checks.find(c => c.id === 'windows' && c.status === 'PASS')?.evidence;
  const network = networkSummary(result);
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
function main() {
  const dir = 'artifacts/ci';
  mkdirSync(dir, { recursive: true });
  const { REQUIRE_RELEASE, GITHUB_SHA: head, GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt } = process.env;
  assert.ok(['true', 'false'].includes(REQUIRE_RELEASE), 'Expected explicit release mode');
  const stability = REQUIRE_RELEASE === 'true' || process.env.INCLUDE_STABILITY === 'true';
  const steps = workflowSteps(process.env, stability);
  const { result, accepted, json, digest, context, markdown } = withEvidenceFiles(dir, (_, group) => {
    const result = {
      head, run, attempt, event: process.env.GITHUB_EVENT_NAME, baseline: policy.baseline,
      rf4: policy.rf4, requireRelease: REQUIRE_RELEASE === 'true',
      ...evaluate(steps, verify(dir, head, run, attempt, stability, group), stability, process.env.A07_RECEIPT),
    };
    // Never emit an upload receipt for an inconsistent decision. A completed
    // failure still returns false and writes its verified diagnostics below.
    const accepted = checkedOutcome(result, result.requireRelease, stability);
    const json = JSON.stringify(result, null, 2) + '\n';
    const digest = sha(json);
    const context = reportContext(process.env, digest);
    const markdown = renderSummary(result);
    return { result, accepted, json, digest, context, markdown };
  });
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    console.error('Could not create the acceptance report.');
    process.exitCode = 1;
  }
}
