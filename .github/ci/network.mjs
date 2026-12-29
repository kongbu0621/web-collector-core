import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { verifyCheckout } from './checkout.mjs';
import { buildDigest, testsDigest, sha } from './core.mjs';

function integer(n, min = 0) {
  assert.ok(Number.isSafeInteger(n) && n >= min, 'Invalid A28 count or time');
  return n;
}

function decode(line) {
  return decodeJson(Buffer.from(line), 'A28', false, (_, token) => {
    assert.match(token, /^(0|[1-9]\d*)$/);
  });
}

function lines(text, count) {
  const rows = text.split('\n');
  assert.equal(rows.pop(), '', 'Incomplete A28 output');
  assert.equal(rows.length, count);
  assert.ok(!text.includes('\r'));
  return rows.map(decode);
}

function workload(text, ns) {
  const [start, round, end] = lines(text, 3);
  const lock = JSON.parse(readFileSync('package-lock.json')).packages;
  const versions = { node: process.version };
  for (const name of ['@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio',
    'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax']) {
    versions[name] = lock['node_modules/' + name].version;
  }
  assert.deepEqual(start, { type: 'start', smoke: true, platform: 'linux', arch: 'x64', versions,
    limits: { concurrency: 3, per_origin_concurrency: 1, max_browsers: 2, max_total_attempts: 12 } });
  const counts = { http: 4, browser: 4, stealth: 4 };
  assert.deepEqual(round, { type: 'round', rounds: 1, pages: 12, counts, peak: 1,
    node_rss: integer(round.node_rss, 1), elapsed_ms: integer(round.elapsed_ms, 1) });
  assert.deepEqual(end, { type: 'end', smoke: true, rounds: 1, pages: 12,
    elapsed_ms: integer(end.elapsed_ms, round.elapsed_ms) });
  assert.ok(end.elapsed_ms <= Math.floor(ns / 1e6));
  return counts;
}

// The Python observer sees connected sockets only. Require independent
// kernel packet counters, with positive controls outside the measurement.
export function checkObservation(data) {
  assert.equal(data.status, 0);
  integer(data.uid, 1);
  assert.match(data.parent, /^net:\[\d+\]$/);
  assert.match(data.namespace, /^net:\[\d+\]$/);
  assert.notEqual(data.namespace, data.parent);
  assert.deepEqual(data.interfaces, ['lo']);
  const after = data.counters[2];
  const packets = integer(after.local_packets, 1);
  assert.deepEqual(data.counters, [
    { local_packets: 0, off4: 0, off6: 0 }, { local_packets: 0, off4: 1, off6: 1 },
    { local_packets: packets, off4: 1, off6: 1 }, { local_packets: packets, off4: 2, off6: 2 },
  ], 'A28 external output or missing control packets');
  const [obs] = lines(data.observer, 1);
  assert.equal(obs.status, 'PASS_SAMPLE');
  assert.equal(obs.vendor_credentials_injected, false);
  assert.match(obs.platform, /^Linux-.*-x86_64[-\w.]*$/);
  assert.equal(obs.code, 0);
  const { observed_ns, samples } = obs.detail;
  assert.ok(integer(observed_ns, 1) <= integer(data.elapsed_ns, 1));
  const pages = workload(obs.detail.workload, observed_ns);
  assert.deepEqual(obs.pages, pages);
  assert.ok(Array.isArray(samples) && samples.length > 0);
  const pids = new Set();
  let local = 0, exited = 0, previous = -1;
  for (const row of samples) {
    previous = integer(row.ns, previous + 1);
    assert.ok(previous < observed_ns);
    assert.equal(row.external, 0);
    assert.equal(row.denied, 0);
    assert.equal(integer(row.closing), integer(row.confirmed));
    assert.ok(Array.isArray(row.retired));
    assert.ok(row.confirmed + row.retired.length <= row.exited);
    assert.ok(Array.isArray(row.pids));
    let pid = 0;
    for (const id of row.pids) {
      pid = integer(id, pid + 1);
      pids.add(pid);
    }
    const retiring = new Set();
    for (const task of row.retired) {
      const pid = integer(task.pid, 1);
      assert.ok(!retiring.has(pid) && !row.pids.includes(pid));
      retiring.add(pid);
      integer(task.birth, 1);
      assert.ok((integer(task.flags) & 4) !== 0);
      assert.equal(task.threads, 1);
      assert.equal(task.fds, 0);
      assert.ok(['gone', 'zombie'].includes(task.terminal));
    }
    if (row.local) assert.ok(row.pids.length);
    local += integer(row.local);
    exited += integer(row.exited);
  }
  assert.equal(obs.denied_live, 0);
  assert.equal(obs.external_observations, 0);
  assert.equal(obs.sample_count, samples.length);
  assert.equal(obs.process_count, integer(pids.size, 4));
  assert.equal(obs.loopback_observations, integer(local, 1));
  assert.equal(obs.exited_observations, integer(exited));
  return { pages, packets, samples: samples.length, processes: pids.size,
    loopbackObservations: local, externalObservations: 0, offLoopbackPackets: 0 };
}

function inputs(head, run, browsers) {
  const { attempt, consumer } = decodeJson(browsers, 'browser report', false);
  return { head, run, attempt, platform: 'linux-x64', node: process.version, build: buildDigest(),
    tests: testsDigest(), browserReport: sha(browsers), packageSha256: consumer.sha256,
    lock: sha(readFileSync('browsers.lock.json')), dependencies: sha(readFileSync('package-lock.json')) };
}

export function checkNetwork(report, expected, attempt) {
  assert.deepEqual(report.inputs, expected);
  assert.match(expected.attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(expected.attempt) <= BigInt(attempt));
  return { ...checkObservation(report.measurement), inputs: expected };
}

export function verifyNetwork(report, browsers, head, run, attempt) {
  return checkNetwork(report, inputs(head, run, browsers), attempt);
}

if (import.meta.main) {
  const { GITHUB_SHA: head, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt,
    COLLECTOR_TEST_BROWSER_MANIFEST: manifest } = process.env;
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.platform + '-' + process.arch, 'linux-x64');
  assert.ok(process.getuid() && process.getgid() && manifest);
  verifyCheckout(head);
  const dir = 'artifacts/ci';
  const before = inputs(head, run, readFileSync(join(dir, 'browsers.json')));
  assert.equal(before.attempt, attempt);
  const output = execFileSync('sudo', ['-n', '/usr/bin/env', '-i', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    '/usr/bin/unshare', '--net', '--pid', '--fork', '--mount-proc', '--kill-child',
    '/usr/bin/python3', '-IB', '.github/ci/network-namespace.py', readlinkSync('/proc/self/ns/net'),
    String(process.getuid()), String(process.getgid()), process.env.PATH, manifest],
  { timeout: 600000, maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  const report = { inputs: before, measurement: decodeJson(output, 'A28 namespace', false) };
  // Retain the measurement on failure. record.mjs emits a receipt only on success.
  console.log(JSON.stringify(report));
  verifyCheckout(head);
  verifyNetwork(report, readFileSync(join(dir, 'browsers.json')), head, run, attempt);
}
