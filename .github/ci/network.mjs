import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { verifyCheckout } from './checkout.mjs';
import { browserInputs } from './browsers.mjs';
import { sha } from './core.mjs';

const counts = { http: 4, browser: 4, stealth: 4 };
// network-audit.py timestamps each sample before sleeping, including the last.
const intervalNs = 25_000_000;

function fields(value, names, numbers = []) {
  const valid = value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length + numbers.length
    && [...names, ...numbers].every(key => Object.hasOwn(value, key));
  assert.ok(valid, 'Unexpected A28 report fields');
  for (const key of numbers) integer(value[key]);
}

function integer(n, min = 0) {
  assert.ok(Number.isSafeInteger(n) && n >= min, 'Invalid A28 count or time');
  return n;
}

export function decodeNetwork(bytes) {
  return decodeJson(bytes, 'A28', false, (key, token) => {
    // A child terminated by a signal has a negative return code.
    assert.match(token, key === 'code' || key === 'status' ? /^(0|-?[1-9]\d*)$/ : /^(0|[1-9]\d*)$/);
  });
}

function lines(text, count) {
  const rows = text.split('\n');
  assert.equal(rows.pop(), '', 'Incomplete A28 output');
  assert.equal(rows.length, count);
  assert.ok(!text.includes('\r'));
  return rows.map(line => decodeNetwork(Buffer.from(line)));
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
  assert.deepEqual(round, { type: 'round', rounds: 1, pages: 12, counts, peak: 1,
    node_rss: integer(round.node_rss, 1), elapsed_ms: integer(round.elapsed_ms, 1) });
  assert.deepEqual(end, { type: 'end', smoke: true, rounds: 1, pages: 12,
    elapsed_ms: integer(end.elapsed_ms, round.elapsed_ms) });
  assert.ok(end.elapsed_ms <= Math.floor(ns / 1e6));
  return end.elapsed_ms;
}

// Validate every field before retaining diagnostics. Real failed runs can
// have nonzero counters, an incomplete workload or unconfirmed exits.
function observer(data) {
  fields(data, ['parent', 'namespace', 'interfaces', 'status', 'counters', 'observer'], ['uid', 'elapsed_ns']);
  assert.match(data.parent, /^net:\[[1-9]\d*\]$/);
  assert.match(data.namespace, /^net:\[[1-9]\d*\]$/);
  assert.deepEqual(data.interfaces, ['lo']);
  assert.ok(Number.isSafeInteger(data.status) && Array.isArray(data.counters));
  for (const counter of data.counters) fields(counter, [], ['local_packets', 'off4', 'off6']);
  const [obs] = lines(data.observer, 1);
  fields(obs, ['status', 'platform', 'code', 'pages', 'vendor_credentials_injected', 'limitations', 'detail'],
    ['process_count', 'sample_count', 'denied_live', 'exited_observations', 'loopback_observations', 'external_observations']);
  assert.ok(['PASS_SAMPLE', 'NOT_PASSED'].includes(obs.status));
  assert.match(obs.platform, /^Linux-[\w.+-]+-x86_64(?:-with-[\w.+-]+)?$/);
  assert.ok(Number.isSafeInteger(obs.code) && typeof obs.vendor_credentials_injected === 'boolean');
  assert.ok(obs.limitations === 'Connected sockets sampled per process. Short-lived connections and unconnected UDP may be missed.',
    'Missing or changed A28 sampling limitations');
  fields(obs.detail, ['samples', 'workload'], ['root_pid', 'observed_ns']);
  integer(obs.detail.root_pid, 2);
  const endMs = obs.detail.workload === null ? null : workload(obs.detail.workload, obs.detail.observed_ns);
  assert.deepEqual(obs.pages, endMs === null ? {} : counts);
  assert.ok(Array.isArray(obs.detail.samples));
  for (const row of obs.detail.samples) {
    fields(row, ['pids', 'retired'], ['ns', 'closing', 'confirmed', 'local', 'external', 'denied', 'exited']);
    assert.ok(Array.isArray(row.pids) && Array.isArray(row.retired));
    for (const pid of row.pids) integer(pid, 1);
    for (const task of row.retired) {
      fields(task, ['terminal'], ['pid', 'birth', 'flags', 'threads', 'fds']);
      assert.ok([null, 'gone', 'zombie'].includes(task.terminal));
    }
  }
  return { obs, endMs };
}

export function readMeasurement(output) {
  try {
    const data = decodeNetwork(output);
    observer(data);
    return data;
  } catch {
    // JSON parse errors and assertion diffs can include untrusted source text.
    throw new Error('Malformed A28 diagnostics');
  }
}

// The Python observer sees connected sockets only. Require independent
// kernel packet counters, with positive controls outside the measurement.
export function checkObservation(data) {
  const { obs, endMs } = observer(data);
  assert.equal(data.status, 0);
  integer(data.uid, 1);
  assert.notEqual(data.namespace, data.parent);
  const after = data.counters[2];
  const packets = integer(after.local_packets, 1);
  assert.deepEqual(data.counters, [
    { local_packets: 0, off4: 0, off6: 0 }, { local_packets: 0, off4: 1, off6: 1 },
    { local_packets: packets, off4: 1, off6: 1 }, { local_packets: packets, off4: 2, off6: 2 },
  ], 'A28 external output or missing control packets');
  assert.equal(obs.status, 'PASS_SAMPLE');
  assert.equal(obs.vendor_credentials_injected, false);
  assert.equal(obs.code, 0);
  const { observed_ns, samples, root_pid: parent } = obs.detail;
  assert.ok(integer(observed_ns, 1) <= integer(data.elapsed_ns, 1));
  assert.notEqual(obs.detail.workload, null, 'Missing A28 workload');
  assert.ok(samples.length > 0);
  const lastLive = new Map();
  const lastRetired = new Map(), zombiePids = new Set();
  let local = 0, exited = 0, earliest = 0;
  for (const [index, row] of samples.entries()) {
    earliest = integer(row.ns, earliest) + intervalNs;
    assert.ok(earliest <= observed_ns, 'Incomplete A28 sampling interval');
    assert.equal(row.external, 0);
    assert.equal(row.denied, 0);
    assert.equal(row.closing, row.confirmed);
    assert.ok(row.confirmed + row.retired.length <= row.exited);
    // Only a race with the workload's final exit can leave no process
    // observations at all. An empty interval cannot precede another poll.
    assert.ok(row.pids.length || row.exited || index + 1 === samples.length, 'Missing A28 process tree');
    // PID 1 runs network-namespace.py, outside the observed workload.
    let pid = 1;
    for (const id of row.pids) {
      pid = integer(id, pid + 1);
      assert.ok(!zombiePids.has(pid), 'A28 live sample after confirmed retirement');
      if (pid === parent) assert.ok(!lastRetired.has(pid), 'A28 workload parent resumed after retirement');
      lastLive.set(pid, row.ns);
    }
    const retiring = new Set();
    for (const task of row.retired) {
      const pid = integer(task.pid, 2);
      assert.ok(!retiring.has(pid) && !row.pids.includes(pid));
      retiring.add(pid);
      integer(task.birth, 1);
      assert.ok(integer(task.flags) <= 0xffffffff && (task.flags & 4) !== 0);
      assert.equal(task.threads, 1);
      assert.equal(task.fds, 0);
      assert.ok(['gone', 'zombie'].includes(task.terminal));
      // A zombie seen after sampling still owned the PID at the last sample,
      // even if another confirmation then saw it reaped.
      const prior = lastRetired.get(pid);
      // poll() reaps the parent before terminal checks. A descendant may
      // still be a zombie or reuse a PID, but the parent cannot do either.
      if (pid === parent) {
        assert.equal(task.terminal, 'gone', 'A28 workload parent was not reaped');
        if (prior) assert.equal(prior.birth, task.birth, 'A28 workload parent identity changed');
      }
      if (prior) {
        if (prior.birth === task.birth)
          assert.equal(prior.liveBefore, lastLive.get(pid), 'A28 live sample between retirements of the same task');
        const consistent = prior.birth === task.birth
          ? prior.terminal !== 'gone' || task.terminal === 'gone'
          : prior.birth < task.birth && !zombiePids.has(pid);
        assert.ok(consistent, 'Inconsistent A28 terminal order');
      }
      if (task.terminal === 'zombie') zombiePids.add(pid);
      lastRetired.set(pid, { birth: task.birth, terminal: task.terminal, liveBefore: lastLive.get(pid) });
    }
    // A later poll means the parent was still present after this interval.
    // An anonymous exit can account for it only in the final sample.
    const last = index + 1 === samples.length;
    const anonymous = row.exited > retiring.size;
    const empty = !row.pids.length && !row.exited;
    const liveParent = row.pids.includes(parent);
    assert.ok(liveParent || retiring.has(parent) || (last && (anonymous || empty)),
      'Missing A28 workload parent');
    // The workload clock starts after observation starts. Once the parent
    // is exiting, even the final 25 ms confirmation cannot count as work.
    if (!liveParent) assert.ok(endMs <= Math.floor(row.ns / 1e6), 'A28 workload outlasted its parent');
    if (row.local) assert.ok(row.pids.length);
    local += row.local;
    exited += row.exited;
  }
  assert.equal(obs.denied_live, 0);
  assert.equal(obs.external_observations, 0);
  assert.equal(obs.sample_count, samples.length);
  assert.equal(obs.process_count, integer(lastLive.size, 4));
  assert.equal(obs.loopback_observations, integer(local, 1));
  assert.equal(obs.exited_observations, integer(exited));
  return { pages: obs.pages, packets, samples: samples.length, processes: lastLive.size,
    loopbackObservations: local, externalObservations: 0, offLoopbackPackets: 0 };
}

function inputs(head, run, browsers) {
  const expected = browserInputs(head, run, 'linux-x64');
  let attempt, packageSha256;
  try {
    const browser = decodeJson(browsers, 'browser report', false);
    assert.deepEqual(browser.inputs, expected);
    attempt = browser.attempt;
    packageSha256 = browser.consumer.sha256;
    assert.match(attempt, /^[1-9]\d*$/);
    assert.match(packageSha256, /^[a-f0-9]{64}$/);
  } catch {
    throw new Error('Invalid browser inputs for A28');
  }
  return { head, run, attempt, platform: expected.platform, node: expected.node, build: expected.build,
    tests: expected.testsSha256, browserReport: sha(browsers), packageSha256,
    lock: expected.lock, dependencies: sha(readFileSync('package-lock.json')) };
}

function checkAttempt(producer, attempt) {
  assert.match(producer, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(BigInt(producer) <= BigInt(attempt), 'A28 evidence from a later attempt');
}

export function checkNetwork(report, expected, attempt) {
  fields(report, ['inputs', 'measurement']);
  assert.deepEqual(report.inputs, expected);
  checkAttempt(expected.attempt, attempt);
  return { ...checkObservation(report.measurement), inputs: expected };
}

// Publication sees a summary, not the raw samples. Verify each claim it uses.
export function checkNetworkEvidence(evidence, attempt) {
  fields(evidence, ['pages', 'packets', 'samples', 'processes', 'loopbackObservations',
    'externalObservations', 'offLoopbackPackets', 'inputs', 'reportSha256']);
  fields(evidence.inputs, ['head', 'run', 'attempt', 'platform', 'node', 'build', 'tests',
    'browserReport', 'packageSha256', 'lock', 'dependencies']);
  assert.deepEqual(evidence.pages, counts);
  integer(evidence.samples, 1);
  integer(evidence.packets, 1);
  integer(evidence.processes, 4);
  integer(evidence.loopbackObservations, 1);
  assert.equal(evidence.externalObservations, 0);
  assert.equal(evidence.offLoopbackPackets, 0);
  assert.equal(evidence.inputs.platform, 'linux-x64');
  assert.equal(evidence.inputs.node, process.version);
  assert.match(evidence.inputs.head, /^[a-f0-9]{40}$/);
  assert.match(evidence.inputs.run, /^[1-9]\d*$/);
  checkAttempt(evidence.inputs.attempt, attempt);
  assert.match(evidence.reportSha256, /^[a-f0-9]{64}$/);
  for (const key of ['lock', 'build', 'tests', 'browserReport', 'packageSha256', 'dependencies'])
    assert.match(evidence.inputs[key], /^[a-f0-9]{64}$/);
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
    String(process.getuid()), String(process.getgid()), process.env.PATH, manifest, process.version],
  { timeout: 600000, maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  const report = { inputs: before, measurement: readMeasurement(output) };
  // Retain recognized measurements on failure. record.mjs emits a receipt only on success.
  console.log(JSON.stringify(report));
  verifyCheckout(head);
  verifyNetwork(report, readFileSync(join(dir, 'browsers.json')), head, run, attempt);
}
