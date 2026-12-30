// Check what can be established from the summary itself, even when an
// unrelated job failed. Replaying TAP, logs and packages still needs the archive.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { browserFiles } from './browsers.mjs';
import { buildDigest, coreFiles, testsDigest } from './core.mjs';
import { checkoutCandidate } from './candidate.mjs';
import { minimumCoreTests, sha, shards } from './evidence.mjs';
import { checkObservationSpan, checkTrends } from './stability-samples.mjs';
import { checkTimeout, checkWindowsHost, expectedRows, serialNativeMs, windowsNative } from './native-report.mjs';
import policy from './pr21.json' with { type: 'json' };

const root = new URL('../../', import.meta.url);
const source = path => readFileSync(new URL(path, root));
const project = source('package.json');
const { name, version } = JSON.parse(project);
const pinnedInputs = [['package.json', sha(project)], ['dependencies', sha(source('package-lock.json'))]];
const digest = /^[a-f0-9]{64}$/;
function count(n, min = 1) {
  assert.ok(Number.isSafeInteger(n) && n >= min, 'Invalid evidence count');
}

const matchesLine = (text, hash) => ['\n', '', '\r\n'].some(end => sha(text + end) === hash);

function matchesJson(value, hash) {
  const pretty = JSON.stringify(value, null, 2);
  return matchesLine(JSON.stringify(value), hash) || matchesLine(pretty, hash) ||
    matchesLine(pretty.replaceAll('\n', '\r\n'), hash);
}

// A21 has no run-specific fields. Its success bytes are reproducible even
// when the summary retains only their digest. Keep the offline fixture's
// earlier position for journal_unchanged as well as the producer's order.
const readonlyResult = {
  test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
  events: 0, network: 0, existing_file_unchanged: true,
  initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
  sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
  journal_unchanged: true, restored: { status: 'success', network: 1 },
};
export function checkReadonly(reportSha256, record) {
  if (record !== undefined) assert.deepEqual(record, readonlyResult);
  const { initialized, sync_denied, restored, ...first } = readonlyResult;
  assert.ok(matchesJson(readonlyResult, reportSha256) ||
    matchesJson({ ...first, initialized, sync_denied, restored }, reportSha256), 'Cannot reproduce A21 evidence');
}

export function checkBaselineMetadata(info, reportSha256) {
  assert.match(info.tree, /^[a-f0-9]{40}$/);
  assert.equal(new Date(info.checkedAt).toISOString(), info.checkedAt);
  assert.match(info.python, /^Python 3\.11\.\d+$/);
  assert.match(info.npm, /^\d+\.\d+\.\d+$/);
  // baselineInputs uses Git --name-status --no-renames and core.quotePath.
  // The raw baseline validator also compares the exact ordered Git output.
  assert.ok(Array.isArray(info.changedTests));
  const paths = new Set();
  for (const row of info.changedTests) {
    assert.match(row, /^[ADMT]\t(?:tests\/[^\r\n\t]+|"tests\/[^\r\n\t]+")$/, 'Baseline differs: invalid test change');
    const path = row.slice(2).replace(/^"|"$/g, '');
    assert.ok(!paths.has(path) && path.split('/').every(part => part && part !== '.' && part !== '..'),
      'Baseline differs: invalid or repeated test path');
    paths.add(path);
  }
  // The summary retains every baseline field, including the assessment
  // clock. Reproduce the producer's bytes even without an A07 receipt.
  // Keep compact JSON for existing offline checks. A07 still requires
  // the exact indented output with a final LF.
  assert.ok(matchesJson(info, reportSha256), 'Cannot reproduce baseline evidence');
}

export function checkSchemas(baseline) {
  const hashes = Object.entries(baseline.sha256).filter(([name]) => name.startsWith('schemas/'));
  assert.equal(hashes.length, policy.schemas);
  assert.deepEqual(hashes.map(([f]) => f).sort(), readdirSync(new URL('schemas/', root)).map(f => 'schemas/' + f).sort());
  for (const [file, hash] of hashes) assert.equal(hash, sha(source(file)));
  return { schemas: hashes.length };
}

function checkAttempt(value, attempt) {
  assert.match(value, /^[1-9]\d*$/);
  assert.ok(BigInt(value) <= BigInt(attempt), 'Future attempt');
}

const counters = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'topLevel'];
function checkCounts(row, minimum) {
  count(row.tests, minimum);
  count(row.suites, 0);
  count(row.topLevel, minimum);
  assert.ok(row.topLevel <= row.tests + row.suites);
  assert.equal(row.pass, row.tests, 'Cannot reproduce browsers, rules or shard counts');
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(row[key], 0, key);
}

function checkPassedTests(row, minimum = 1) {
  count(row.files);
  checkCounts(row, Math.max(row.files, minimum));
  checkFields(row.hashes, ['tap', 'cases']);
  for (const key of ['tap', 'cases']) assert.match(row.hashes[key], digest);
}

export function checkParts(core, attempt) {
  checkFields(core, ['build', 'testsSha256', 'trace', 'files', 'tests', 'pass', 'parts']);
  assert.ok(core.trace);
  count(core.files, policy.testFiles);
  assert.equal(core.files, coreFiles().length, 'Cannot reproduce core file count');
  assert.equal(policy.reviewedCoreParts.length, shards);
  count(core.tests);
  assert.ok(core.tests >= minimumCoreTests, 'Cannot reproduce core test count');
  assert.equal(core.pass, core.tests, 'Cannot reproduce core pass count');
  assert.ok(Array.isArray(core.parts) && core.parts.length === shards);
  let total = 0;
  for (const [i, part] of core.parts.entries()) {
    checkFields(part, ['index', 'attempt', 'files', ...counters, 'hashes']);
    assert.equal(part.index, i + 1);
    checkAttempt(part.attempt, attempt);
    checkPassedTests(part);
    // partition() assigns the remainder to the first shards, in order.
    assert.equal(part.files, Math.floor(core.files / shards) + Number(i < core.files % shards), 'Cannot reproduce core file counts');
    // Per-file case records have no timings or attempt numbers. A new TAP
    // duration is valid, but moving passes or case digests between shards is not.
    const { tests, suites, topLevel, hashes } = part;
    assert.deepEqual({ tests, suites, topLevel, cases: hashes.cases }, policy.reviewedCoreParts[i],
      'Changed reviewed core partition ' + part.index);
    total += part.tests;
  }
  assert.equal(total, core.tests);
  // cases.ndjson includes the distinct files assigned to each shard.
  assert.equal(new Set(core.parts.map(p => p.hashes.cases)).size, shards, 'Repeated shard cases');
  assert.equal(new Set(core.parts.map(p => p.hashes.tap)).size, shards, 'Repeated shard TAP');
}

function checkNetwork(row) {
  assert.deepEqual(row.pages, { http: 4, browser: 4, stealth: 4 });
  for (const k of ['packets', 'samples', 'loopbackObservations']) count(row[k]);
  count(row.processes, 4);
  assert.equal(row.offLoopbackPackets, 0);
  assert.equal(row.externalObservations, 0);
}

function checkStability(row, attempt) {
  checkFields(row, ['inputs', 'attempt', 'hashes', 'report', 'samples', 'overlap', 'nativeCases', 'children', 'reportSha256']);
  checkFields(row.inputs, ['head', 'run', 'platform', 'node', 'build', 'tests', 'packageSha256', 'browserLock', 'dependencies']);
  assert.equal(row.attempt, attempt);
  const { report, samples, children, hashes } = row;
  checkFields(report, ['structural_checks', 'rounds', 'pages', 'elapsed_ms', 'per_backend', 'resources',
    'node_rss', 'window_rss', 'window_processes', 'limits']);
  checkFields(samples, ['peak_fds', 'root_fds', 'tree_fds', 'observed_ns']);
  checkFields(children, ['reaped', 'exits', 'worker_ns', 'checked_ns', 'empty']);
  assert.equal(report.structural_checks, 'PASS');
  assert.equal(report.limits,
    'Review trends and provenance separately. Input and consistency checks do not attest to a host or prove no leaks.');
  count(report.elapsed_ms, 7_200_000);
  count(report.pages, 200);
  count(report.rounds);
  assert.equal(report.pages, 12 * report.rounds);
  assert.equal(report.per_backend, 4 * report.rounds);
  const stats = report.resources;
  checkFields(stats, ['type', 'elapsed_s', 'samples', 'peak_rss', 'peak_processes', 'peak_cpu_pct', 'observed_processes',
    'surviving', 'zombies', 'exit_code', 'smoke', 'duration_and_pages_met', 'inputs_unchanged', 'checks_ok']);
  assert.equal(stats.type, 'resources');
  assert.equal(stats.smoke, false);
  for (const k of ['duration_and_pages_met', 'inputs_unchanged', 'checks_ok']) assert.equal(stats[k], true);
  for (const k of ['exit_code', 'surviving', 'zombies']) assert.equal(stats[k], 0);
  count(stats.samples);
  count(samples.observed_ns, 7_200_000_000_000);
  checkObservationSpan(report, samples);
  count(stats.peak_rss);
  count(stats.peak_processes, 2);
  count(stats.observed_processes, stats.peak_processes);
  count(Math.round(stats.peak_cpu_pct * 1000));
  assert.equal(Math.round(stats.peak_cpu_pct * 100) / 100, stats.peak_cpu_pct);
  count(samples.peak_fds);
  checkTrends(report, samples);
  // The parallel retry wait, native cases and observer exit checks are
  // all outside the sampled workload (stability.mjs).
  // Each probe logs /slow then the 503 at strictly increasing positive
  // microseconds before waiting 500 ms. The two probes can overlap.
  const parallelNs = (2 + 500_000) * 1000;
  count(children.worker_ns, samples.observed_ns + parallelNs + (minimumNativeMs + 2000) * 1_000_000);
  count(children.checked_ns, children.worker_ns);
  assert.equal(children.empty, true);
  count(children.reaped, 0);
  assert.ok(children.reaped <= children.checked_ns);
  assert.ok(children.exits && typeof children.exits === 'object' && !Array.isArray(children.exits));
  let reaped = 0;
  for (const [key, n] of Object.entries(children.exits)) {
    const code = Number(key);
    assert.ok(String(code) === key && Number.isInteger(code) && code >= -64 && code <= 255);
    count(n);
    reaped += n;
  }
  assert.equal(reaped, children.reaped);
  assert.deepEqual(row.overlap, { peak: 2, sources: 2, pages: 4, retries: 2 });
  assert.equal(row.nativeCases, cases);
  const files = ['observer.ndjson', 'samples.ndjson', 'children.json', 'parallel.json', 'lifecycle.json'];
  assert.equal(Object.keys(hashes).length, files.length + report.rounds);
  for (const file of files) assert.match(hashes[file], digest);
  for (let i = 0; i < report.rounds; i++) assert.match(hashes['round-' + i + '.json'], digest);
  // The five logs have different formats and each round has fresh run IDs.
  assert.equal(new Set(Object.values(hashes)).size, files.length + report.rounds, 'Repeated A29 file');
}

function platformLock(path) {
  const bytes = source(path);
  const { builds } = JSON.parse(bytes);
  const probe = build => ({ build, version: builds[build].version, archive: builds[build].archive_sha256,
    launch: true, guard: true });
  return { hash: sha(bytes), probes: { chromium: probe('chromium-headless'), camoufox: probe('camoufox') } };
}

const linux = platformLock('browsers.lock.json');
const win = platformLock('browser-locks/win32-x64.json');
const nativePlan = expectedRows(linux.probes);
const cases = nativePlan.length, minimumNativeMs = serialNativeMs(nativePlan);

// Only fields emitted by the corresponding validator belong in a passing
// summary. In particular, a browser installation has just one review, on
// the outer job, and the installer checklists have exact lengths.
const installFields = ['package', 'sha256', 'checks', 'inspectedRuns', 'directDependencies', 'dependencyDifferences'];
function checkFields(row, fields) {
  assert.deepEqual(Object.keys(row).sort(), fields.toSorted(), 'Unexpected summary evidence fields');
}

// Multiple jobs can refer to the same input. No report or test record
// can itself be one of those inputs, or another producer's output.
function checkDistinctReports(successful, inputs, tarball, browserReceipt) {
  const hashes = new Set(inputs);
  function add(hash) {
    assert.ok(!hashes.has(hash), 'Repeated evidence file across reports');
    hashes.add(hash);
  }
  // The tarball is shared by several producers. Agreement on its digest
  // cannot turn a source file, a tree or a browser archive into the package.
  if (tarball) add(tarball);
  // A28 still identifies the browser file when the regression validator
  // failed. When it passed, its own reportSha256 registers that file.
  if (browserReceipt) add(browserReceipt);
  for (const { id, evidence } of successful) {
    if (!evidence) continue;
    if (id !== 'core') add(evidence.reportSha256);
    if (id === 'core') {
      for (const part of evidence.parts) {
        add(part.hashes.tap);
        add(part.hashes.cases);
      }
    } else if (id === 'browsers' || id === 'stability') {
      for (const hash of Object.values(evidence.hashes)) add(hash);
    }
  }
}

export function sameCandidate({ head, run, attempt, checks }) {
  const successful = checks.filter(c => c.status === 'PASS');
  const { baseline, rules, schemas, inventory, architecture, compatibility, readonly, core, consumer, browsers, network, windows, stability } =
    Object.fromEntries(successful.map(c => [c.id, c.evidence]));
  // Compare every available source. Losing a reference job must not disable
  // the comparison between the remaining producers.
  const pins = new Map(pinnedInputs);
  // Agreement between producers alone cannot identify the checkout. Read
  // only inputs used by successful jobs so a failed build can still report.
  const hasBuild = core || browsers || network || windows || stability;
  if (baseline || hasBuild) pins.set('tests', testsDigest());
  if (hasBuild) pins.set('build', buildDigest());
  function match(name, value) {
    assert.match(value, digest, name);
    if (pins.has(name)) assert.equal(value, pins.get(name), name);
    else pins.set(name, value);
  }
  if (rules) {
    checkFields(rules, [...counters, 'reportSha256']);
    checkCounts(rules, policy.rules.length);
  }
  if (schemas) {
    checkFields(schemas, ['schemas', 'reportSha256']);
    assert.equal(schemas.schemas, policy.schemas, 'Cannot reproduce schemas evidence');
    assert.ok(matchesLine('Schemas verified: ' + policy.schemas, schemas.reportSha256), 'Cannot reproduce schemas evidence');
  }
  if (readonly) checkFields(readonly, ['reportSha256']);
  if (inventory) checkFields(inventory, ['installed', 'redistribution_clearance', 'reportSha256']);
  for (const [id, evidence] of Object.entries({ architecture, compatibility })) {
    if (!evidence) continue;
    checkFields(evidence, ['checks', 'reportSha256']);
    assert.equal(evidence.checks, policy[id].length, 'Cannot reproduce ' + id + ' check count');
  }
  if (baseline) {
    checkFields(baseline, ['baseline', 'head', 'tree', 'version', 'node', 'testFiles', 'testsSha256', 'changedTests',
      'sha256', 'checkedAt', 'npm', 'python', 'platform', 'arch', 'reportSha256']);
    assert.equal(Object.keys(baseline.sha256).length, 3 + policy.schemas, 'Unexpected baseline digests');
    const { reportSha256, ...info } = baseline;
    checkBaselineMetadata(info, reportSha256);
    // Baseline hashes are recorded before the independent schema check runs.
    checkSchemas(baseline);
    assert.equal(baseline.head, head);
    assert.equal(baseline.baseline, policy.baseline);
    assert.equal(baseline.platform, 'linux');
    assert.equal(baseline.arch, 'x64');
    assert.equal(baseline.node, process.version);
    assert.equal(baseline.version, version);
    count(baseline.testFiles, policy.testFiles);
    assert.equal(baseline.testFiles, coreFiles().length);
    match('tests', baseline.testsSha256);
    match('dependencies', baseline.sha256['package-lock.json']);
    match('package.json', baseline.sha256['package.json']);
    assert.equal(baseline.sha256['browsers.lock.json'], linux.hash);
  }
  if (core) {
    checkParts(core, attempt);
    if (baseline) assert.equal(core.files, baseline.testFiles);
    match('build', core.build);
    match('tests', core.testsSha256);
  }
  if (consumer) {
    checkFields(consumer, [...installFields, 'integrity', 'review', 'candidate', 'reportSha256']);
    const { candidate } = consumer;
    assert.equal(consumer.inspectedRuns, 18);
    assert.equal(consumer.checks, policy.consumer.length, 'Cannot reproduce consumer check count');
    assert.match(consumer.integrity, /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/);
    assert.deepEqual(candidate, checkoutCandidate(source));
    assert.equal(consumer.package, name + '-' + version + '.tgz');
    match('package', consumer.sha256);
    match('dependencies', candidate.lock);
  }
  if (browsers) {
    checkFields(browsers, [...counters, 'files',
      'probes', 'attempt', 'build', 'testsSha256', 'lock', 'hashes', 'consumer', 'review', 'reportSha256']);
    checkFields(browsers.consumer, installFields);
    assert.equal(browsers.files, browserFiles().length, 'Cannot reproduce browsers file count');
    checkPassedTests(browsers, Object.values(policy.browserFiles).flat().length);
    count(browsers.tests, policy.browserTests);
    assert.equal(browsers.consumer.inspectedRuns, 22);
    assert.equal(browsers.consumer.checks, policy.consumer.length + policy.browserConsumer.length,
      'Cannot reproduce browsers consumer check count');
    checkAttempt(browsers.attempt, attempt);
    assert.equal(browsers.lock, linux.hash);
    assert.deepEqual(browsers.probes, linux.probes);
    match('build', browsers.build);
    match('tests', browsers.testsSha256);
    match('package', browsers.consumer.sha256);
    assert.equal(browsers.consumer.package, name + '-' + version + '.tgz');
  }
  function checkInputs({ inputs }, platform, key, lock) {
    assert.equal(inputs.head, head);
    assert.equal(inputs.run, run);
    assert.equal(inputs.node, process.version);
    assert.equal(inputs.platform, platform);
    assert.equal(inputs[key], lock.hash);
    match('build', inputs.build);
    match('tests', inputs.tests);
    match('dependencies', inputs.dependencies);
    match('package', inputs.packageSha256);
  }
  if (network) {
    checkInputs(network, 'linux-x64', 'lock', linux);
    checkNetwork(network);
    checkAttempt(network.inputs.attempt, attempt);
    assert.match(network.inputs.browserReport, digest);
    if (browsers) {
      assert.equal(network.inputs.browserReport, browsers.reportSha256);
      assert.equal(network.inputs.attempt, browsers.attempt);
    }
  }
  if (windows) {
    checkFields(windows, ['inputs', 'attempt', 'host', 'probes', 'cases', 'timeouts', 'inspected',
      'directDependencies', 'review', 'reportSha256']);
    checkFields(windows.inputs, ['head', 'run', 'platform', 'node', 'build', 'tests', 'lock', 'packageSha256',
      'dependencies', 'native']);
    checkFields(windows.host, ['cpu', 'machine', 'npm', 'os', 'python', 'release', 'runner', 'sqlite']);
    checkInputs(windows, 'win32-x64', 'lock', win);
    checkAttempt(windows.attempt, attempt);
    assert.deepEqual(windows.probes, win.probes);
    assert.equal(windows.cases, cases, 'Cannot reproduce windows cases');
    const launchers = { cmd: cases, powershell: cases, sh: cases };
    assert.deepEqual(windows.inspected, { initial: launchers, reinstalled: launchers });
    checkWindowsHost(windows.host);
    assert.deepEqual(windows.inputs.native, windowsNative(JSON.parse(source('package-lock.json')).packages));
    const modes = ['http', 'browser', 'stealth'];
    checkFields(windows.timeouts, modes);
    for (const mode of modes) checkTimeout(mode, windows.timeouts[mode]);
  }
  if (stability) {
    checkInputs(stability, 'linux-x64', 'browserLock', linux);
    checkStability(stability, attempt);
  }
  const { package: tarball, ...inputs } = Object.fromEntries(pins);
  const installs = [consumer, browsers, windows].filter(Boolean);
  // coverage() verified these files independently of the package job.
  // Several features can legitimately share a single implementation.
  const trace = core?.trace;
  const traceInputs = trace ? [trace.coreSha256, trace.requirementsSha256, trace.matrixSha256,
    ...Object.values(trace.functions).map(f => f.sha256)] : [];
  checkDistinctReports(successful, [
    ...Object.values(inputs), ...traceInputs, linux.hash, win.hash,
    ...Object.values(baseline?.sha256 ?? {}), ...Object.values(consumer?.candidate.hashes ?? {}),
    ...(consumer?.candidate.browsers.map(b => b.sha256) ?? []),
    ...[linux, win].flatMap(lock => Object.values(lock.probes).map(p => p.archive)),
    ...installs.flatMap(job => [job.review.tree, job.review.checkedAgainst]),
  ], tarball, browsers ? undefined : network?.inputs.browserReport);
  if (readonly) checkReadonly(readonly.reportSha256);
}
