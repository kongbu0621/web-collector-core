import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { consumerReport } from '../../scripts/dependency-inventory.mjs';
import { buildDigest, coreFiles, sha, shards } from './core.mjs';
import { checkCore, totals } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };

const required = ['checkout', 'node', 'python', 'environment', 'rules', 'baseline', 'build',
  'schemas', 'inventory', 'rf4', 'architecture', 'compatibility', 'readonly', 'consumer', 'core'];
const stepOnly = new Set(['checkout', 'node', 'python', 'environment', 'build', 'rf4']);

// This workflow has no external/browser evidence producers. Never promote
// an earlier build's reports or user-supplied booleans into release passes.
const external = [
  ['Linux x64 locked browsers and relocated npm package', 'NOT_RUN'],
  ['A28 cloud independence audit', 'NOT_RUN'],
  ['A29 two-hour stability on candidate', 'NOT_RUN'],
  ['A07 authorized source and applicable sample', 'BLOCKED'],
  ['Windows x86_64 locked builds and native acceptance', 'BLOCKED'],
  ['Release candidate, licence review and final evidence', 'NOT_RUN'],
];
function checkList(report, names) {
  assert.equal(report.status, 'PASS');
  assert.ok(Array.isArray(report.checks));
  const seen = new Set(report.checks);
  assert.equal(seen.size, report.checks.length, 'Duplicate check');
  for (const name of names) assert.ok(seen.has(name), 'Missing check ' + name);
  return { checks: seen.size };
}

export function checkConsumer(report, filename, bytes) {
  checkList(report, policy.consumer);
  assert.equal(report.package, filename);
  assert.equal(report.sha256, sha(bytes), 'Consumer tested a different tarball');
  return { package: filename, sha256: report.sha256, checks: report.checks.length };
}

function checkInventory(r) {
  const lock = JSON.parse(readFileSync('package-lock.json')).packages;
  const builds = JSON.parse(readFileSync('browsers.lock.json')).builds;
  assert.equal(r.browser_lock_sha256, sha(readFileSync('browsers.lock.json')));
  assert.deepEqual(r.external_browser_artifacts, Object.entries(builds)
    .map(([name, build]) => ({ name, version: build.version, sha256: build.archive_sha256 })));
  assert.equal(r.redistribution_clearance, 'NOT_ASSESSED');
  assert.equal(r.dependency_count, r.packages.length);
  assert.deepEqual(r.packages.map(p => p.path).sort(), Object.keys(lock).filter(Boolean).sort());
  const licenses = {};
  for (const p of r.packages) {
    assert.equal(p.version, lock[p.path].version);
    assert.equal(p.license, lock[p.path].license);
    assert.equal(typeof p.installed, 'boolean');
    assert.ok(p.installed || lock[p.path].optional === true);
    assert.ok(Array.isArray(p.notices));
    for (const notice of p.notices) assert.match(notice.sha256, /^[a-f0-9]{64}$/);
    licenses[p.license] = (licenses[p.license] ?? 0) + 1;
  }
  assert.deepEqual(r.declarations, licenses);
  assert.deepEqual(r.explicit_review, r.packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p => p.path));
  assert.equal(r.installed, r.packages.filter(p => p.installed).length);
}

// Replay the consumer's delta against the checkout lock. An empty or edited
// differences list must not hide a different installation behind the same hash.
function checkResolution(deps) {
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const pins = new Map(Object.entries(lock.packages));
  pins.delete('');
  for (const path of deps.sourceOnly) pins.delete(path);
  for (const pin of deps.differences) pins.set(pin.path, pin);
  const omitted = new Set(deps.omitted);
  const inventory = Array.from(pins, ([path, { version, license, integrity }]) =>
    ({ path, version, license, integrity, installed: !omitted.has(path) }));
  assert.deepEqual(deps, consumerReport(inventory, lock));
}

export function verify(dir, head, run, attempt) {
  const read = name => readFileSync(join(dir, name), 'utf8');
  const json = name => JSON.parse(read(name + '.json'));
  return {
    rules() {
      const counts = totals(read('report-tests.tap'));
      assert.ok(counts.tests >= 11, 'Missing CI tests');
      return counts;
    },
    baseline() {
      const info = json('baseline');
      assert.equal(info.baseline, policy.baseline);
      assert.match(head, /^[a-f0-9]{40}$/);
      assert.equal(info.head, head);
      assert.equal(info.node, 'v' + readFileSync('.nvmrc', 'utf8').trim());
      assert.match(info.python, /^Python 3\.11\.\d+$/);
      assert.match(info.npm, /^\d+\.\d+\.\d+$/);
      assert.equal(info.platform, 'linux');
      assert.equal(info.arch, 'x64');
      assert.equal(info.node, process.version);
      assert.equal(info.testFiles, coreFiles().length);
      assert.equal(info.version, JSON.parse(readFileSync('package.json')).version);
      for (const file of ['package.json', 'package-lock.json', 'browsers.lock.json']) {
        assert.equal(info.sha256[file], sha(readFileSync(file)));
      }
      return info;
    },
    schemas() {
      assert.equal(read('schemas.txt').trim(), 'Schemas verified: ' + policy.schemas);
      const hashes = Object.entries(json('baseline').sha256).filter(([name]) => name.startsWith('schemas/'));
      assert.equal(hashes.length, policy.schemas);
      assert.deepEqual(hashes.map(([f]) => f).sort(), readdirSync('schemas').map(f => 'schemas/' + f).sort());
      for (const [file, hash] of hashes) assert.equal(hash, sha(readFileSync(file)));
      return { schemas: hashes.length };
    },
    inventory() {
      const r = json('dependencies');
      assert.equal(r.status, 'INVENTORY_VERIFIED');
      assert.equal(r.lock_sha256, sha(readFileSync('package-lock.json')));
      assert.equal(r.version, json('baseline').version);
      assert.equal(r.platform, 'linux');
      assert.equal(r.architecture, 'x64');
      checkInventory(r);
      return { installed: r.installed, redistribution_clearance: r.redistribution_clearance };
    },
    architecture() {
      const r = json('architecture');
      assert.equal(r.baseline, policy.rf4);
      assert.equal(r.schemas, policy.schemas);
      assert.ok(Number.isSafeInteger(r.modules) && r.modules > 0);
      assert.equal(r.modules, r.declarations);
      return checkList(r, policy.architecture);
    },
    compatibility() {
      const r = json('compatibility');
      assert.equal(r.previous_commit, policy.rf4);
      assert.equal(r.journal_format, 4);
      assert.equal(r.current_runtime, json('baseline').version.split('-').at(-1));
      assert.equal(r.previous_runtime, 'rf3');
      for (const hashes of [r.terminal_content_sha256, r.paused_content_sha256]) {
        assert.deepEqual(Object.keys(hashes).sort(), ['events.jsonl', 'records.jsonl', 'run.sqlite']);
        for (const hash of Object.values(hashes)) assert.match(hash, /^[a-f0-9]{64}$/);
      }
      return checkList(r, policy.compatibility);
    },
    readonly() {
      assert.deepEqual(json('readonly'), {
        test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
        events: 0, network: 0, existing_file_unchanged: true, journal_unchanged: true,
        initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
        sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
        restored: { status: 'success', network: 1 },
      });
    },
    consumer() {
      const pack = json('pack');
      assert.equal(pack.length, 1);
      const file = pack[0].filename;
      assert.equal(basename(file), file);
      assert.equal(file, 'web-collector-core-' + json('baseline').version + '.tgz');
      const bytes = readFileSync(join(dir, file));
      const report = json('consumer');
      const evidence = checkConsumer(report, file, bytes);
      const [pkg] = pack;
      assert.equal(pkg.name, 'web-collector-core');
      assert.equal(pkg.version, json('baseline').version);
      assert.equal(pkg.size, bytes.length);
      assert.equal(pkg.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'));
      assert.equal(pkg.entryCount, report.files);
      assert.equal(pkg.files.length, report.files);
      const paths = new Set(pkg.files.map(f => f.path));
      assert.equal(paths.size, pkg.files.length);
      assert.equal(pkg.unpackedSize, pkg.files.reduce((size, f) => size + f.size, 0));
      assert.equal(report.buildFiles, pkg.files.filter(f => f.path.startsWith('dist/')).length);
      const assets = ['scripts/install-browsers.mjs', 'examples/python-consumer.py',
        'browsers.lock.json', ...readdirSync('schemas').map(f => 'schemas/' + f)];
      assert.equal(report.assets, assets.length);
      for (const name of ['package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/cli/index.js', ...assets])
        assert.ok(paths.has(name), name);
      const deps = report.consumerDependencies;
      checkResolution(deps);
      return { ...evidence, dependencyDifferences: deps.differences.length };
    },
    core() {
      const groups = Array.from({ length: shards }, (_, i) => 'core-' + (i + 1));
      assert.deepEqual(readdirSync(join(dir, 'shards')).sort(), groups.sort());
      return checkCore(coreFiles(), i => ({
        manifest: json('shards/core-' + i + '/files'),
        tap: read('shards/core-' + i + '/results.tap'),
        cases: read('shards/core-' + i + '/cases.ndjson'),
      }), head, run, attempt, buildDigest());
    },
  };
}
export function evaluate(steps, validators) {
  const checks = required.map(id => {
    const outcome = steps[id]?.outcome;
    if (outcome === 'failure') return { id, status: 'FAIL' };
    if (outcome === 'cancelled') return { id, status: 'BLOCKED' };
    if (outcome !== 'success') return { id, status: 'NOT_RUN' };
    try {
      if (stepOnly.has(id)) return { id, status: 'PASS' };
      assert.equal(typeof validators[id], 'function', 'Missing validator: ' + id);
      return { id, status: 'PASS', evidence: validators[id]() };
    } catch (error) {
      return { id, status: 'FAIL', reason: error.message.slice(0, 300) };
    }
  });
  const aggregate = items => items.some(c => c.status === 'FAIL') ? 'FAIL'
    : items.every(c => c.status === 'PASS') ? 'PASS' : 'BLOCKED';
  const releaseChecks = external.map(([id, status]) => ({ id, status }));
  return { ci: aggregate(checks), release: aggregate([...checks, ...releaseChecks]), checks, releaseChecks,
    optional: [{ id: 'GX10 ARM64 browser qualification (P1)', status: 'NOT_RUN' }] };
}
export function accepts(result, requireRelease) {
  return result.ci === 'PASS' && (!requireRelease || result.release === 'PASS');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = 'artifacts/ci';
  mkdirSync(dir, { recursive: true });
  const { STEP_RESULTS, REQUIRE_RELEASE, GITHUB_SHA: head, GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt } = process.env;
  assert.ok(['true', 'false'].includes(REQUIRE_RELEASE), 'Expected explicit release mode');
  const steps = JSON.parse(STEP_RESULTS);
  // A successful download cannot turn a failed test process into a pass.
  if (steps.core?.outcome !== 'failure' && process.env.CORE_OUTCOME !== 'success')
    steps.core = { outcome: process.env.CORE_OUTCOME };
  const result = evaluate(steps, verify(dir, head, run, attempt));
  const core = result.checks.find(c => c.id === 'core').evidence;
  const consumer = result.checks.find(c => c.id === 'consumer').evidence;
  const rows = [...result.checks, ...result.releaseChecks, ...result.optional];
  const markdown = [
    '## v0.1 · ' + head,
    '**CI ' + result.ci + ' · Release ' + result.release + '**', '',
    ...(core ? [core.pass + ' core tests passed across ' + core.files + ' files.', ''] : []),
    ...(consumer ? [consumer.checks + ' package checks passed. Consumer dependency differences from source lock: '
      + consumer.dependencyDifferences + '. Review `consumer.json` before release.', ''] : []),
    '| Check | Status |', '| --- | --- |',
    ...rows.map(c => '| ' + c.id + ' | ' + c.status + ' |'), '',
    'Browser, authorized-source and platform evidence must match this candidate.', ''
  ].join('\n');
  writeFileSync(join(dir, 'result.json'), JSON.stringify({
    head, run, attempt, event: process.env.GITHUB_EVENT_NAME, baseline: policy.baseline,
    rf4: policy.rf4, requireRelease: REQUIRE_RELEASE === 'true', ...result,
  }, null, 2) + '\n');
  writeFileSync(join(dir, 'summary.md'), markdown);
  console.log(markdown);
  for (const row of rows) if (row.reason) console.error(row.id, row.reason);
  if (!accepts(result, REQUIRE_RELEASE === 'true')) process.exitCode = 1;
}
