import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkRequiredChildren, consumerReport } from '../../scripts/dependency-inventory.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { buildDigest, buildFiles, coreFiles, sha, shards, testsDigest } from './core.mjs';
import { checkCore, checkCount, checkNames, checkTopLevelTests, decodeText, totals } from './evidence.mjs';
import { verifyBrowsers } from './browsers.mjs';
import { verifyWindows } from './native-report.mjs';
import { baselineInputs } from './baseline.mjs';
import { candidate, checkoutCandidate, reviewed } from './candidate.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';
import { labels, trace, coverage, complete, a28Status } from './trace.mjs';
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

// A partial run may have no candidate step. Check the bytes we actually parse.
function reviewedNotices(file) {
  const bytes = readFileSync('docs/evidence/' + file);
  assert.equal(sha(bytes), reviewed[file], 'Review the original archives for ' + file);
  return bytes;
}

export function checkInventory(r) {
  assert.deepEqual(Object.keys(r).sort(), ['version', 'status', 'platform', 'architecture', 'lock_sha256',
    'browser_lock_sha256', 'external_browser_artifacts', 'dependency_count', 'installed', 'declarations',
    'explicit_review', 'redistribution_clearance', 'packages'].sort(), 'Unexpected dependency inventory fields');
  assert.equal(r.status, 'INVENTORY_VERIFIED');
  assert.equal(r.version, JSON.parse(readFileSync('package.json')).version);
  const archive = decodeJson(reviewedNotices('v01-npm-notices.json'), 'npm notices', false);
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
    assert.deepEqual(Object.keys(p).sort(), ['installed', 'license', 'notices', 'path', 'version'],
      'Unexpected dependency package fields');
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

// Replay the consumer's delta against the checkout lock. An empty or edited
// differences list must not hide a different installation behind the same hash.
export function checkResolution(deps) {
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const pins = new Map(Object.entries(lock.packages));
  pins.delete('');
  for (const path of deps.sourceOnly) pins.delete(path);
  for (const pin of deps.differences) pins.set(pin.path, pin);
  const omitted = new Set(deps.omitted);
  const inventory = Array.from(pins, ([path, { version, license, integrity }]) =>
    ({ path, version, license, integrity, installed: !omitted.has(path) }));
  assert.deepEqual(deps, consumerReport(inventory, lock));
  return checkConsumerTree(inventory, lock);
}

// Consumers resolve transitive ranges independently of the source lock.
// A new resolution remains visible in regular CI and blocks release review.
export function reviewConsumer(deps, platform) {
  const bytes = reviewedNotices('v01-consumer-notices.json');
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
    assert.ok(['win32-x64', 'linux-x64', 'linux-arm64'].includes(platform));
    const [os, cpu] = platform.split('-');
    const omitted = Object.entries(JSON.parse(lock).packages).filter(([, pin]) =>
      (pin.os && !pin.os.includes(os)) || (pin.cpu && !pin.cpu.includes(cpu)) ||
      (pin.libc && (os !== 'linux' || !pin.libc.includes('glibc')))).map(([path]) => path).sort();
    assert.deepEqual(deps.omitted, omitted, 'Different optional platform packages');
  }
  return { status: same ? 'PASS' : 'BLOCKED', platform, checkedAgainst: sha(bytes), installed: deps.installed,
    tree: deps.sha256, differences: deps.differences.length };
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

export function verify(dir, head, run, attempt, stability = false) {
  const read = name => decodeText(readFileSync(join(dir, name)));
  const json = (name, checkNumber) => decodeJson(readFileSync(join(dir, name + '.json')), name, false, checkNumber);
  // Each successful installation must stand on its own in a partial report.
  // Read both files again even if another validator already checked them.
  const packedBuild = () => {
    const pack = json('pack', checkCount);
    assert.equal(pack.length, 1);
    const [pkg] = pack;
    const file = pkg.filename;
    assert.equal(basename(file), file);
    assert.equal(file, 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz');
    const bytes = readFileSync(join(dir, file));
    assert.equal(pkg.size, bytes.length, 'Package size mismatch');
    assert.equal(pkg.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'), 'Package integrity mismatch');
    checkPack(pack);
    return { pkg, bytes };
  };
  const shard = i => {
    const base = 'shards/core-' + i + '/';
    const manifest = json(base + 'files', checkCount);
    // checkCore verifies the values. Only accept the CI producer's fields
    // here, before projection drops any contradictory local or failure flags.
    assert.deepEqual(Object.keys(manifest).sort(),
      ['attempt', 'build', 'files', 'hashes', 'head', 'index', 'node', 'run', 'testsSha256'],
      'Unexpected shard manifest fields in ' + base);
    assert.deepEqual(Object.keys(manifest.hashes).sort(), ['cases', 'tap'], 'Unexpected shard manifest hashes in ' + base);
    return { manifest, tap: read(base + 'results.tap'), cases: read(base + 'cases.ndjson') };
  };
  const recorded = (file, validate, checkNumber) => outputs => {
    const bytes = readFileSync(join(dir, file));
    const reportSha256 = sha(bytes);
    assert.equal(outputs?.sha256, reportSha256, 'Missing or mismatched step output: ' + file);
    return { ...validate(file.endsWith('.json') ? decodeJson(bytes, file, false, checkNumber) : decodeText(bytes)), reportSha256 };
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
      assert.match(head, /^[a-f0-9]{40}$/);
      assert.equal(info.head, head);
      const { checkedAt, python, npm, platform, arch, ...inputs } = info;
      assert.equal(new Date(checkedAt).toISOString(), checkedAt);
      assert.equal(info.node, 'v' + readFileSync('.nvmrc', 'utf8').trim());
      assert.match(python, /^Python 3\.11\.\d+$/);
      assert.match(npm, /^\d+\.\d+\.\d+$/);
      assert.equal(platform, 'linux');
      assert.equal(arch, 'x64');
      assert.deepEqual(inputs, baselineInputs(), 'Baseline differs from the checked-out commit');
      return info;
    }),
    schemas: recorded('schemas.txt', text => {
      assert.equal(text.trim(), 'Schemas verified: ' + policy.schemas);
      const hashes = Object.entries(json('baseline').sha256).filter(([name]) => name.startsWith('schemas/'));
      assert.equal(hashes.length, policy.schemas);
      assert.deepEqual(hashes.map(([f]) => f).sort(), readdirSync('schemas').map(f => 'schemas/' + f).sort());
      for (const [file, hash] of hashes) assert.equal(hash, sha(readFileSync(file)));
      return { schemas: hashes.length };
    }),
    inventory: recorded('dependencies.json', r => {
      assert.equal(r.version, json('baseline').version);
      assert.equal(r.architecture, 'x64');
      checkInventory(r);
      return { installed: r.installed, redistribution_clearance: r.redistribution_clearance };
    }, checkCount),
    architecture: recorded('architecture.json', r => checkArchitecture(r, buildFiles()), checkCount),
    compatibility: recorded('compatibility.json', r => {
      const result = rf4Checks(r, policy.compatibility, ['previous_commit', 'journal_format', 'current_runtime',
        'previous_runtime', 'terminal_content_sha256', 'terminal_after_inspect_sha256',
        'paused_content_sha256', 'paused_after_inspect_sha256']);
      assert.equal(r.previous_commit, policy.rf4);
      assert.equal(r.journal_format, 4);
      const { version } = JSON.parse(readFileSync('package.json'));
      assert.equal(json('baseline').version, version);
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
    }, checkCount),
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
      const { pkg, bytes } = packedBuild();
      assert.equal(pkg.version, json('baseline').version);
      const evidence = checkConsumer(report, pkg.filename, bytes);
      checkLayout(report, pkg);
      const deps = report.consumerDependencies;
      const directDependencies = checkResolution(deps);
      return { ...evidence, integrity: pkg.integrity, directDependencies, dependencyDifferences: deps.differences.length,
        review: reviewConsumer(deps, 'linux-x64'), candidate: candidate(pkg) };
    }),
    browsers: recorded('browsers/browsers.json', report => {
      const evidence = verifyBrowsers(report, join(dir, 'browsers'), head, run, attempt);
      const { pkg, bytes } = packedBuild();
      const consumer = checkBrowserConsumer(report.consumer, bytes, { probes: evidence.probes, pkg });
      return { ...evidence, consumer, review: reviewConsumer(report.consumer.consumerDependencies, 'linux-x64') };
    }),
    ...(stability ? { stability: recorded('stability/stability.json', receipt => {
      // The verifier's assertion diffs can contain arbitrary receipt data.
      const bytes = execFileSync(process.execPath, ['.github/ci/stability.mjs', '--verify', dir, head, run, attempt],
        { input: JSON.stringify(receipt), maxBuffer: 1048576, stdio: ['pipe', 'pipe', 'ignore'] });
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
      const result = checkCore(coreFiles(), shard, {
        head, run, attempt, build: buildDigest(), testsSha256: testsDigest(),
      }, (file, entries) => {
        assert.ok(!index.has(file), file);
        index.set(file, labels(entries));
      });
      return { ...result, trace: trace(index) };
    },
  };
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

export function evaluate(steps, validators, stability = false, receipt = '') {
  const checks = checkIds(stability).map(id => {
    const outcome = steps[id]?.outcome;
    if (outcome === 'failure') return { id, status: 'FAIL' };
    if (outcome === 'cancelled') return { id, status: 'BLOCKED' };
    if (outcome !== 'success') return { id, status: 'NOT_RUN' };
    try {
      if (stepOnly.has(id)) return { id, status: 'PASS' };
      assert.equal(typeof validators[id], 'function', 'Missing validator: ' + id);
      return { id, status: 'PASS', evidence: validators[id](steps[id].outputs) };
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
// Reconcile the independently reported inputs in a successful workflow.
// Raw artifact validation remains the responsibility of verify() and replay().
function sameCandidate({ head, run, attempt, checks }) {
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  const evidence = Object.fromEntries(checks.map(c => [c.id, c.evidence]));
  const { baseline, consumer, core, browsers, network, windows, stability } = evidence;
  for (const { id, evidence: row } of checks)
    if (!stepOnly.has(id) && id !== 'core') assert.match(row.reportSha256, /^[a-f0-9]{64}$/, id);
  assert.equal(baseline.head, head);
  assert.ok(core.trace);
  const dependencies = baseline.sha256['package-lock.json'];
  for (const hash of [dependencies, core.build, core.testsSha256, consumer.sha256])
    assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(consumer.candidate.lock, dependencies);
  assert.equal(browsers.consumer.sha256, consumer.sha256);
  assert.equal(browsers.build, core.build);
  assert.equal(baseline.testsSha256, core.testsSha256);
  assert.equal(browsers.testsSha256, core.testsSha256);
  assert.equal(network.inputs.browserReport, browsers.reportSha256);
  assert.equal(network.inputs.attempt, browsers.attempt);
  // A29 must run on this attempt. Native jobs can be reused in the same run.
  for (const job of [browsers, windows]) {
    assert.match(job.attempt, /^[1-9]\d*$/);
    assert.ok(BigInt(job.attempt) <= BigInt(attempt));
  }
  if (stability) assert.equal(stability.attempt, attempt);
  for (const { inputs } of stability ? [network, windows, stability] : [network, windows]) {
    assert.equal(inputs.head, head);
    assert.equal(inputs.run, run);
    assert.equal(inputs.dependencies, dependencies);
    assert.equal(inputs.build, core.build);
    assert.equal(inputs.tests, core.testsSha256);
    assert.equal(inputs.packageSha256, consumer.sha256);
  }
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
  const { checks, ci, release, releaseChecks, coverage: matrix, optional } = result;
  assert.deepEqual(checks.map(c => c.id), checkIds(stability), 'Unexpected CI checks');
  assert.ok(checks.every(c => ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(c.status)));
  if (requireRelease || 'requireRelease' in result) checks.forEach(checkStep);
  const receipt = receiptFrom(result);
  if (receipt) assert.equal(result.event, 'workflow_dispatch');
  const expected = summarize(checks, stability, receipt);
  assert.equal(ci, expected.ci);
  assert.equal(release, expected.release);
  assert.deepEqual(releaseChecks, expected.releaseChecks);
  assert.deepEqual(matrix, expected.coverage);
  assert.deepEqual(optional, expected.optional);
  if (requireRelease || 'requireRelease' in result) {
    assert.equal(result.requireRelease, requireRelease);
    if (stability) assert.equal(result.event, 'workflow_dispatch');
    const core = checks.find(row => row.id === 'core');
    assert.equal(Boolean(core.evidence?.trace), core.status === 'PASS', 'Unexpected or missing core trace');
    const consumer = checks.find(row => row.id === 'consumer');
    if (consumer.status === 'PASS')
      assert.deepEqual(consumer.evidence.candidate, checkoutCandidate(), 'Candidate differs from the checkout');
    if (ci === 'PASS') sameCandidate(result);
  }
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
  const passed = id => result.checks.find(c => c.id === id && c.status === 'PASS')?.evidence;
  const core = passed('core');
  const consumer = passed('consumer');
  const browsers = passed('browsers');
  const windows = passed('windows');
  const network = a28Status(result.checks) === 'PASS'
    ? result.checks.find(c => c.id === 'network').evidence : undefined;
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
  const { STEP_RESULTS, REQUIRE_RELEASE, GITHUB_SHA: head, GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt } = process.env;
  assert.ok(['true', 'false'].includes(REQUIRE_RELEASE), 'Expected explicit release mode');
  const steps = JSON.parse(STEP_RESULTS);
  // A successful download cannot turn a failed test process into a pass.
  if (steps.core?.outcome !== 'failure' && process.env.CORE_OUTCOME !== 'success')
    steps.core = { outcome: process.env.CORE_OUTCOME };
  const stability = REQUIRE_RELEASE === 'true' || process.env.INCLUDE_STABILITY === 'true';
  if (stability) steps.stability = browserStep(steps.stability, process.env.STABILITY_OUTCOME, process.env.STABILITY_SHA256);
  steps.windows = browserStep(steps.windows, process.env.WINDOWS_OUTCOME, process.env.WINDOWS_SHA256);
  Object.assign(steps, browserOutcomes(steps.browsers, process.env));
  const result = {
    head, run, attempt, event: process.env.GITHUB_EVENT_NAME, baseline: policy.baseline,
    rf4: policy.rf4, requireRelease: REQUIRE_RELEASE === 'true',
    ...evaluate(steps, verify(dir, head, run, attempt, stability), stability, process.env.A07_RECEIPT),
  };
  const json = JSON.stringify(result, null, 2) + '\n';
  const markdown = renderSummary(result);
  writeFileSync(join(dir, 'result.json'), json);
  writeFileSync(join(dir, 'summary.md'), markdown);
  console.log(markdown);
  for (const row of result.checks) if (row.reason) console.error(row.id, row.reason);
  // A completed FAIL or BLOCKED report is useful evidence too. A crash before
  // both writes must never authorize publication of an existing summary.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'sha256=' + sha(json) + '\n');
  if (!accepts(result, result.requireRelease, stability)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    console.error('Could not create the acceptance report.');
    process.exitCode = 1;
  }
}
