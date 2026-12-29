// Check what can be established from the summary itself, even when an
// unrelated job failed. Replaying TAP, logs and packages still needs the archive.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { browserFiles } from './browsers.mjs';
import { buildDigest, coreFiles, testsDigest } from './core.mjs';
import { checkoutCandidate } from './candidate.mjs';
import { minimumCoreTests, sha, shards } from './evidence.mjs';
import { checkTrends } from './stability-samples.mjs';
import { checkTimeout, checkWindowsHost, expectedRows, windowsNative } from './native-report.mjs';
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

export function checkBaselineMetadata(info) {
  assert.match(info.tree, /^[a-f0-9]{40}$/);
  assert.equal(new Date(info.checkedAt).toISOString(), info.checkedAt);
  assert.match(info.python, /^Python 3\.11\.\d+$/);
  assert.match(info.npm, /^\d+\.\d+\.\d+$/);
  assert.ok(Array.isArray(info.changedTests) && info.changedTests.every(row => typeof row === 'string' && row.includes('\t')));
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
  for (const key of ['tap', 'cases']) assert.match(row.hashes[key], digest);
}

export function checkParts(core, attempt) {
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
}

function checkNetwork(row) {
  assert.deepEqual(row.pages, { http: 4, browser: 4, stealth: 4 });
  for (const k of ['packets', 'samples', 'loopbackObservations']) count(row[k]);
  count(row.processes, 4);
  assert.equal(row.offLoopbackPackets, 0);
  assert.equal(row.externalObservations, 0);
}

function checkStability(row, attempt) {
  assert.equal(row.attempt, attempt);
  const { report, samples, children, hashes } = row;
  assert.equal(report.structural_checks, 'PASS');
  count(report.elapsed_ms, 7_200_000);
  count(report.pages, 200);
  count(report.rounds);
  assert.equal(report.pages, 12 * report.rounds);
  assert.equal(report.per_backend, 4 * report.rounds);
  const stats = report.resources;
  assert.equal(stats.type, 'resources');
  assert.equal(stats.smoke, false);
  for (const k of ['duration_and_pages_met', 'inputs_unchanged', 'checks_ok']) assert.equal(stats[k], true);
  for (const k of ['exit_code', 'surviving', 'zombies']) assert.equal(stats[k], 0);
  count(stats.samples);
  count(samples.observed_ns, 7_200_000_000_000);
  assert.ok(Number.isFinite(stats.elapsed_s) && stats.elapsed_s >= 7200);
  assert.ok(Math.abs(samples.observed_ns / 1e9 - stats.elapsed_s) <= 0.005001);
  assert.ok(report.elapsed_ms <= Math.round(stats.elapsed_s * 1000) + 5);
  assert.ok(stats.samples <= Math.floor(samples.observed_ns / 500_000_000));
  count(stats.peak_rss);
  count(stats.peak_processes, 2);
  count(stats.observed_processes, stats.peak_processes);
  assert.ok(Number.isFinite(stats.peak_cpu_pct) && stats.peak_cpu_pct > 0);
  count(samples.peak_fds);
  checkTrends(report, samples);
  count(children.worker_ns, samples.observed_ns);
  count(children.checked_ns, children.worker_ns);
  assert.equal(children.empty, true);
  count(children.reaped, 0);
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
const cases = expectedRows(linux.probes).length;

export function sameCandidate({ head, run, attempt, checks }) {
  const successful = checks.filter(c => c.status === 'PASS');
  const { baseline, rules, schemas, architecture, compatibility, core, consumer, browsers, network, windows, stability } =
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
  if (rules) checkCounts(rules, policy.rules.length);
  if (schemas) assert.equal(schemas.schemas, policy.schemas, 'Cannot reproduce schemas evidence');
  if (architecture) count(architecture.checks, policy.architecture.length);
  if (compatibility) count(compatibility.checks, policy.compatibility.length);
  if (baseline) {
    checkBaselineMetadata(baseline);
    if (schemas) checkSchemas(baseline);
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
    const { candidate } = consumer;
    assert.equal(consumer.inspectedRuns, 18);
    count(consumer.checks, policy.consumer.length);
    assert.match(consumer.integrity, /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/);
    assert.deepEqual(candidate, checkoutCandidate(source));
    assert.equal(consumer.package, name + '-' + version + '.tgz');
    match('package', consumer.sha256);
    match('dependencies', candidate.lock);
  }
  if (browsers) {
    assert.equal(browsers.files, browserFiles().length, 'Cannot reproduce browsers file count');
    checkPassedTests(browsers, Object.values(policy.browserFiles).flat().length);
    count(browsers.tests, policy.browserTests);
    assert.equal(browsers.consumer.inspectedRuns, 22);
    count(browsers.consumer.checks, new Set([...policy.consumer, ...policy.browserConsumer]).size);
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
    checkInputs(windows, 'win32-x64', 'lock', win);
    checkAttempt(windows.attempt, attempt);
    assert.deepEqual(windows.probes, win.probes);
    assert.equal(windows.cases, cases, 'Cannot reproduce windows cases');
    checkWindowsHost(windows.host);
    assert.deepEqual(windows.inputs.native, windowsNative(JSON.parse(source('package-lock.json')).packages));
    for (const mode of ['http', 'browser', 'stealth']) checkTimeout(mode, windows.timeouts[mode]);
  }
  if (stability) {
    checkInputs(stability, 'linux-x64', 'browserLock', linux);
    checkStability(stability, attempt);
  }
}
