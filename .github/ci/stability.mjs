import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { machine, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildDigest, testsDigest, sha } from './core.mjs';
import { verifyCheckout } from './checkout.mjs';
import { expectedRows } from './native-report.mjs';
import { decodeLine, decodeSamples, rawDirectory, readReceipt, readRegular } from './stability-archive.mjs';
import { verifyArchive } from '../../scripts/verify-stability.mjs';
import { replayRound } from './stability-pages.mjs';
import { replayObservation, replayProgress } from './stability-samples.mjs';
import { replayParallel } from './stability-parallel.mjs';

const pkg = 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz';
const inputs = (head, run, tar) => ({ head, run, platform: 'linux-x64', node: process.version,
  build: buildDigest(), tests: testsDigest(), packageSha256: sha(readRegular(tar)),
  browserLock: sha(readFileSync('browsers.lock.json')), dependencies: sha(readFileSync('package-lock.json')) });

function lifecycle(rows) {
  const { builds } = JSON.parse(readFileSync('browsers.lock.json'));
  const probes = { chromium: builds['chromium-headless'], camoufox: builds.camoufox };
  let timeoutMs = 0;
  const outcomes = rows.map(row => {
    if (row.operation !== 'timeout') return row;
    const { duration_ms, ...outcome } = row;
    const limit = row.mode === 'http' ? 1800 : 15000;
    assert.ok(Number.isSafeInteger(duration_ms) && duration_ms >= limit - 1 && duration_ms < 45000);
    timeoutMs += duration_ms;
    return outcome;
  });
  assert.deepEqual(outcomes, expectedRows(probes));
  return { nativeCases: rows.length, timeoutMs };
}

function inspect(dir) {
  const stream = readRegular(join(dir, 'observer.ndjson'));
  const { rows, report } = verifyArchive(stream);
  const start = rows.find(r => r.type === 'start');
  const windows = rows.filter(r => r.type === 'window');
  const rounds = rows.filter(r => r.type === 'round');
  assert.equal(rows[0].machine, 'x86_64');
  assert.equal(start.platform + '-' + start.arch, 'linux-x64');
  assert.equal(start.versions.node, process.version);
  assert.equal(start.smoke, false);
  const hashes = { 'observer.ndjson': sha(stream) };
  const raw = name => {
    const bytes = readRegular(join(dir, name));
    hashes[name] = sha(bytes);
    return bytes;
  };
  const json = file => decodeLine(raw(file), file);
  const data = decodeSamples(raw('samples.ndjson'));
  const { samples, children, clock, setupNs } = replayObservation(data, windows, report, json('children.json'));
  assert.ok(samples.observed_ns >= 7200000000000);
  const runs = new Set(), timeline = [];
  let origin;
  for (const [i, round] of rounds.entries()) {
    const detail = json('round-' + i + '.json');
    replayRound(detail, round, rounds[i - 1]?.elapsed_ms ?? 0, start, runs, clock);
    timeline.push({ first: detail.trace[0][2], end: round.elapsed_ms });
    origin ??= detail.base;
    assert.equal(detail.base, origin);
  }
  assert.equal(runs.size, rounds.length * 3);
  replayProgress(data, windows, timeline, report.elapsed_ms, clock);
  // The worker runs the parallel fixture, then three serial timeout cases,
  // then the observer. None of those time spans can overlap.
  const { nativeCases, timeoutMs } = lifecycle(json('lifecycle.json'));
  const overlap = replayParallel(json('parallel.json'), setupNs - timeoutMs * 1_000_000,
    { runs, versions: start.versions });
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(hashes).sort());
  // Flag material sustained changes for investigation. These review triggers
  // are additional to process exit, file removal and per-page checks.
  for (const [name, values, allowance] of [
    ['workload RSS', report.node_rss, 64 * 1024 * 1024],
    ['tree RSS', report.window_rss, 256 * 1024 * 1024],
    ['tree processes', report.window_processes, 2],
    ['workload descriptors', samples.root_fds, 4],
    ['tree descriptors', samples.tree_fds, 64],
  ]) assert.ok(values.last_median - values.first_median <= allowance, 'Review growth in ' + name);
  return { hashes, report, samples, overlap, nativeCases, children };
}

export function verifyStability(receipt, dir, head, run, attempt, tar) {
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.deepEqual(Object.keys(receipt).sort(), ['attempt', 'inputs', 'npm', 'python', 'result', 'temporary']);
  assert.deepEqual(receipt.inputs, inputs(head, run, tar ?? join(dir, pkg)));
  assert.equal(receipt.attempt, attempt);
  assert.match(receipt.python, /^Python 3\.\d+\.\d+$/);
  assert.match(receipt.npm, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(receipt.temporary, { remaining: 0, removed: true });
  const result = inspect(rawDirectory(dir, tar === undefined));
  assert.deepEqual(receipt.result, result);
  return { inputs: receipt.inputs, attempt, ...result };
}

if (import.meta.main && process.argv[2] === '--verify') {
  assert.equal(process.argv.length, 7);
  const [dir, head, run, attempt] = process.argv.slice(3);
  const bytes = readFileSync(0);
  assert.ok(bytes.equals(readReceipt(dir)), 'A29 input differs from archived receipt');
  const receipt = decodeLine(bytes, 'stability.json');
  console.log(JSON.stringify(verifyStability(receipt, dir, head, run, attempt)));
} else if (import.meta.main) {
  assert.equal(process.argv.length, 2);
  const { GITHUB_SHA: head, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt,
    COLLECTOR_TEST_BROWSER_MANIFEST: manifest } = process.env;
  assert.equal(process.platform + '-' + process.arch, 'linux-x64');
  assert.equal(machine(), 'x86_64');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.RUNNER_ARCH, 'X64');
  assert.ok(head && run && attempt && manifest);
  verifyCheckout(head);
  const dir = resolve('artifacts/ci');
  const tar = resolve('artifacts/package', pkg);
  const raw = join(dir, 'stability', 'raw');
  const before = inputs(head, run, tar);
  mkdirSync(join(dir, 'stability'));
  mkdirSync(raw);
  const scratch = mkdtempSync(join(tmpdir(), 'stability-'));
  const temp = join(scratch, 'tmp');
  const python = '/usr/bin/python3';
  const receipt = { inputs: before, attempt,
    python: execFileSync(python, ['--version'], { encoding: 'utf8' }).trim(),
    npm: execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim() };
  try {
    mkdirSync(temp);
    const fd = openSync(join(raw, 'children.json'), 'wx');
    try {
      execFileSync(python, ['-I', '-B', '.github/ci/stability-children.py', process.execPath, scratch, raw], {
        stdio: ['ignore', fd, 'inherit'], env: { ...process.env, TMPDIR: temp },
      });
    } finally { closeSync(fd); }
    receipt.temporary = { remaining: readdirSync(temp).length };
  } finally { rmSync(scratch, { recursive: true }); }
  assert.equal(lstatSync(scratch, { throwIfNoEntry: false }), undefined);
  receipt.temporary.removed = true;
  receipt.result = inspect(raw);
  verifyCheckout(head);
  verifyStability(receipt, dir, head, run, attempt, tar);
  console.log(JSON.stringify(receipt));
}
