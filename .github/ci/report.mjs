import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coreFiles, partition, shards } from './core.mjs';
import policy from './pr21.json' with { type: 'json' };

const required = ['checkout', 'node', 'python', 'environment', 'baseline', 'build',
  'schemas', 'inventory', 'rf4', 'architecture', 'compatibility', 'readonly', 'consumer', 'core'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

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
export function totals(tap) {
  assert.match(tap, /^TAP version 13\r?\n/);
  assert.match(tap.trimEnd(), /\n# duration_ms \d+(?:\.\d+)?$/);
  const plans = [...tap.matchAll(/^1\.\.(\d+)\r?$/gm)];
  assert.equal(plans.length, 1, 'Missing or duplicated TAP plan');
  const topLevel = [...tap.matchAll(/^ok (\d+)(?: |$)/gm)];
  assert.equal(topLevel.length, Number(plans[0][1]));
  assert.ok(topLevel.length > 0 && topLevel.every((m, i) => Number(m[1]) === i + 1));
  assert.doesNotMatch(tap, /^\s*(?:not ok |Bail out!)/m);
  const rows = [...tap.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm)];
  const counts = Object.fromEntries(rows.map(([, key, value]) => [key, Number(value)]));
  assert.equal(rows.length, 6, 'Missing or duplicated TAP summary');
  assert.equal(Object.keys(counts).length, 6);
  assert.ok(Number.isSafeInteger(counts.tests) && counts.tests > 0);
  assert.equal([...tap.matchAll(/^[ \t]*ok \d+(?: |$)/gm)].length, counts.tests, 'TAP case count mismatch');
  assert.equal(counts.pass, counts.tests);
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(counts[key], 0, key);
  return counts;
}

export function checkCore(files, readShard, head, run) {
  const parts = [];
  let tests = 0;
  for (let index = 1; index <= shards; index++) {
    const { manifest, tap } = readShard(index);
    assert.equal(manifest.head, head);
    assert.equal(manifest.run, run);
    assert.equal(manifest.node, process.version);
    assert.equal(manifest.index, index);
    assert.deepEqual(manifest.files, partition(files, index), 'Incorrect files in shard ' + index);
    const counts = totals(tap);
    tests += counts.tests;
    parts.push({ index, attempt: manifest.attempt, files: manifest.files.length, ...counts, sha256: sha(tap) });
  }
  assert.ok(tests >= policy.tests, 'Below PR 21 regression baseline');
  return { files: files.length, tests, pass: tests, parts };
}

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

export function verify(dir, head, run) {
  const read = name => readFileSync(join(dir, name), 'utf8');
  const json = name => JSON.parse(read(name + '.json'));
  return {
    baseline() {
      const info = json('baseline');
      assert.equal(info.baseline, policy.baseline);
      assert.equal(info.head, head);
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
      return { installed: r.installed, redistribution_clearance: r.redistribution_clearance };
    },
    architecture() {
      const r = json('architecture');
      assert.equal(r.baseline, policy.rf4);
      assert.equal(r.schemas, policy.schemas);
      return checkList(r, policy.architecture);
    },
    compatibility() {
      const r = json('compatibility');
      assert.equal(r.previous_commit, policy.rf4);
      assert.equal(r.journal_format, 4);
      assert.equal(r.current_runtime, json('baseline').version.split('-').at(-1));
      return checkList(r, policy.compatibility);
    },
    readonly() {
      const r = json('readonly');
      assert.equal(r.access, 'EACCES');
      assert.equal(r.journal_unchanged, true);
      assert.equal(r.restored.status, 'success');
    },
    consumer() {
      const pack = json('pack');
      assert.equal(pack.length, 1);
      const file = pack[0].filename;
      assert.equal(basename(file), file);
      assert.equal(file, 'web-collector-core-' + json('baseline').version + '.tgz');
      return checkConsumer(json('consumer'), file, readFileSync(join(dir, file)));
    },
    core() {
      return checkCore(coreFiles(), i => ({
        manifest: json('shards/core-' + i + '/files'),
        tap: read('shards/core-' + i + '/results.tap'),
      }), head, run);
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
      return { id, status: 'PASS', evidence: validators[id]?.() };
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
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = 'artifacts/ci';
  mkdirSync(dir, { recursive: true });
  const { STEP_RESULTS, REQUIRE_RELEASE, GITHUB_SHA: head, GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt, GITHUB_STEP_SUMMARY: summary } = process.env;
  const steps = JSON.parse(STEP_RESULTS);
  // A successful download cannot turn a failed test process into a pass.
  if (steps.core?.outcome !== 'failure' && process.env.CORE_OUTCOME !== 'success')
    steps.core = { outcome: process.env.CORE_OUTCOME };
  const result = evaluate(steps, verify(dir, head, run));
  const core = result.checks.find(c => c.id === 'core').evidence;
  const rows = [...result.checks, ...result.releaseChecks, ...result.optional];
  const markdown = [
    '## v0.1 · ' + head,
    '**CI ' + result.ci + ' · Release ' + result.release + '**', '',
    ...(core ? [core.pass + ' core tests passed across ' + core.files + ' files.', ''] : []),
    '| Check | Status |', '| --- | --- |',
    ...rows.map(c => '| ' + c.id + ' | ' + c.status + ' |'), '',
    'Browser, authorized-source and platform evidence must match this candidate.', ''
  ].join('\n');
  writeFileSync(join(dir, 'result.json'), JSON.stringify({
    head, run, attempt, event: process.env.GITHUB_EVENT_NAME, baseline: policy.baseline,
    rf4: policy.rf4, requireRelease: REQUIRE_RELEASE === 'true', ...result,
  }, null, 2) + '\n');
  writeFileSync(join(dir, 'summary.md'), markdown);
  if (summary) appendFileSync(summary, markdown);
  console.log(markdown);
  for (const row of rows) if (row.reason) console.error(row.id, row.reason);
  if (!accepts(result, REQUIRE_RELEASE === 'true')) process.exitCode = 1;
}
