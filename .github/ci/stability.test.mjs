import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserStep, evaluate, verify } from './report.mjs';
import { execFileSync } from 'node:child_process';
import { replayChildren, replayObservation, replaySamples } from './stability-samples.mjs';
import { checkHit } from './stability-pages.mjs';
import { parallel, replayParallel } from './stability-parallel.mjs';

test('A29 requires the job, receipt and same candidate with no automatic short-run credit', () => {
  const steps = Object.fromEntries(evaluate({}, {}, true).checks.map(c => [c.id, { outcome: 'success' }]));
  const checks = Object.fromEntries(Object.keys(verify('unused', '', '', '', true)).map(id => [id, () => ({})]));
  const state = enabled => evaluate(steps, checks, enabled).releaseChecks.find(c => c.id.startsWith('A29')).status;
  assert.equal(state(false), 'NOT_RUN');
  assert.equal(state(true), 'PASS');
  steps.stability = browserStep({ outcome: 'success' }, 'failure', 'a'.repeat(64));
  assert.equal(state(true), 'FAIL');
  assert.equal(evaluate(steps, checks, true).ci, 'FAIL');
  steps.stability = browserStep({ outcome: 'success' }, 'cancelled');
  assert.equal(state(true), 'BLOCKED');
  steps.stability = browserStep({ outcome: 'skipped' }, 'success');
  assert.equal(state(true), 'NOT_RUN');
  assert.equal(evaluate(steps, checks, true).ci, 'BLOCKED');
  steps.stability = { outcome: 'success' };
  steps.inputs = { outcome: 'failure' };
  assert.equal(state(true), 'FAIL');
  steps.inputs = { outcome: 'success' };
  delete checks.stability;
  assert.equal(state(true), 'FAIL');
  checks.stability = () => { throw Error('Invalid original observations'); };
  assert.equal(state(true), 'FAIL');
});

test('A29 replays PID identities, CPU, descriptors, windows, tail and post-exit totals', () => {
  const rows = [];
  for (let i = 0; i < 121; i++) rows.push({ index: i, at: (i + 1) * 500000000, root: 100,
    new: i === 0 ? [[100,1],[101,2]] : [],
    processes: [[100,1,200,10,(i + 1) * 10000],[101,2,i === 120 ? 800 : 500,20,(i + 1) * 30000]],
    rss: i === 120 ? 1000 : 700, count: 2, cpu: 800 });
  rows.push({ observed_ns: 60500000000, checked_ns: 62500000000, observed: 2, alive: 0, zombies: 0, exit_code: 0 });
  const stats = { samples: 121, peak_rss: 1000, peak_processes: 2, peak_cpu_pct: 8,
    observed_processes: 2, elapsed_s: 60.5 };
  const windows = [{ peak_rss: 700, peak_processes: 2, peak_cpu_pct: 8, elapsed_s: 60 }];
  assert.equal(replaySamples(rows, windows, stats).peak_fds, 30);
  for (const change of [
    d => d.splice(4, 1), d => d[5].index++, d => d[1].at = d[0].at,
    d => d[4].processes.push(d[4].processes[0]), d => d[0].root++, d => d[0].new.pop(),
    d => d[2].processes[0][3] = -1, d => d[2].processes[0][4] += 100000,
    d => d[4].rss++, d => d[0].cpu++, d => d[1].count--, d => d[120].rss++,
    d => d.at(-1).alive++, d => d.at(-1).zombies++, d => d.at(-1).checked_ns--,
    d => d.at(-1).exit_code = 1, d => d[100].processes[0][1]++,
  ]) {
    const modified = structuredClone(rows);
    change(modified);
    assert.throws(() => replaySamples(modified, windows, stats));
  }
  assert.throws(() => replaySamples(rows, windows, { ...stats, peak_rss: 700 }));
  assert.throws(() => replaySamples(rows, [{ ...windows[0], peak_rss: 1000 }], stats));
});

test('A29 bounds fixture timestamps across rounds with one monotonic clock offset', () => {
  // Whole microseconds on the server and whole milliseconds in the trace.
  const clock = {};
  checkHit(clock, 10000, 0, 0);
  checkHit(clock, 11999, 1, 1);
  // Both times are rounded down. The offset is strictly between 9999
  // and 10001 us, so a third hit at 13000 us is still possible.
  checkHit({ ...clock }, 12000, 2, 2);
  checkHit({ ...clock }, 12999, 2, 2);
  checkHit({ ...clock }, 13000, 2, 2);
  assert.throws(() => checkHit({ ...clock }, 13001, 2, 2), /cannot fit/);
  assert.throws(() => checkHit({ ...clock }, 11999, 2, 2), /out of order/);
  assert.throws(() => checkHit({ ...clock }, 20000, 3, 4), /cannot fit/);
  assert.throws(() => checkHit({}, 999, 1, 2), /cannot fit/);
});

test('A29 bounds the final observation gap and validates empty PID lists', () => {
  const data = Array.from({ length: 5 }, (_, index) => ({
    index, at: (index + 1) * 500000000, root: 1, new: index ? [] : [[1,1],[2,2]],
    processes: index === 4 ? [] : [[1,1,100,1,0],[2,2,200,2,0]],
    rss: index === 4 ? 0 : 300, count: index === 4 ? 0 : 2, cpu: 0,
  }));
  const finish = { observed_ns: 7499999999, checked_ns: 9500000000, observed: 2, alive: 0, zombies: 0, exit_code: 0 };
  const stats = { samples: 5, observed_processes: 2, peak_rss: 300, peak_processes: 2, peak_cpu_pct: 0, elapsed_s: 7.5 };
  const replay = rows => replaySamples([...rows, finish], [], stats);
  assert.equal(replay(data).peak_fds, 3);
  const observe = (elapsed_ms, worker_ns) => replayObservation([...data, finish], [],
    { resources: stats, elapsed_ms },
    { subreaper: true, worker: 3, exit_code: 0, worker_ns, checked_ns: 9600000000, reaped: [], empty: true });
  const observed = observe(7499, finish.checked_ns + 1);
  assert.ok(observed.children.empty);
  assert.equal(observed.setupNs, 1);
  checkHit({ ...observed.clock }, 1999, 0, 0);
  assert.throws(() => checkHit({ ...observed.clock }, 2000, 0, 0), /cannot fit/);
  assert.throws(() => observe(7500, finish.checked_ns), /complete workload/);
  assert.throws(() => observe(7499, finish.checked_ns - 1));
  for (const field of ['new', 'processes']) {
    const rows = structuredClone(data);
    rows.at(-1)[field] = '';
    assert.throws(() => replay(rows), /PID lists/);
  }
  finish.observed_ns++;
  assert.throws(() => replay(data), /observation gap/);
});

test('A29 requires overlapping source requests and both retries to finish', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'parallel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actual = await parallel(root);
  assert.deepEqual(replayParallel(actual), { peak: 2, sources: 2, pages: 4, retries: 2 });
  const lastNs = Math.max(...actual.hits.map(log => log[2][4])) * 1000;
  assert.equal(replayParallel(actual, lastNs).retries, 2);
  assert.throws(() => replayParallel(actual, lastNs - 1), /worker setup time/);
  for (const change of [
    r => r.trace.shift(), r => r.hits[0].pop(), r => r.hits[1][1][2] = 200,
    r => r.hits[0][0][4] = r.hits[1][0][3] - 1,
    r => r.hits[1][2][3] = r.hits[1][1][4] + 499999,
    r => r.streams.second[6].data.error.retryable = false,
    r => r.streams.first[7].timestamp = r.streams.first[5].timestamp,
    r => r.streams.first[11].data.counts.attempts--,
    r => r.streams.first[11].data.elapsed_ms = 0,
    r => r.streams.second[11].data.elapsed_ms = 60001,
    r => r.streams.first[2].data.duration_ms = 60001,
    r => r.hits[1][2][4] += 60001000,
  ]) {
    const copy = structuredClone(actual);
    change(copy);
    assert.throws(() => replayParallel(copy));
  }
});

test('A29 binds the parallel probe to its jobs, retry deadlines and delivered records', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actual = await parallel(root);
  const { first, second } = actual.streams;
  const runs = new Set([second[0].run_id]);
  assert.throws(() => replayParallel(actual, Infinity, { runs }), /Reused workload run ID/);
  // A delayed failed-result event may be emitted exactly when the retry is due.
  const delayed = structuredClone(actual);
  const events = delayed.streams.first;
  events[6].timestamp = events[7].timestamp = events[6].data.not_before;
  assert.equal(replayParallel(delayed).retries, 2);
  const shift = (stamp, ms) => new Date(Date.parse(stamp) + ms).toISOString();
  for (const change of [
    e => e[0].data.config_hash = '0'.repeat(64),
    e => e[0].data.versions.node = 'v24.0.0-test',
    e => e[1].data.backend = 'chromium',
    e => e[2].data.not_before = e[2].timestamp,
    e => e[3].data.collected_at = shift(e[2].timestamp, 1),
    e => e[4].data.discovery.enqueued++,
    e => e[5].timestamp = shift(e[4].timestamp, -1),
    e => e[6].data.not_before = shift(e[5].timestamp, 499),
    e => e[6].data.not_before = shift(e[6].timestamp, 501),
    e => e[6].data.error.attempt_count++,
    e => e[7].timestamp = shift(e[6].data.not_before, -1),
    e => e[8].data.browser_version = '1',
    e => e[9].data.run_id = second[0].run_id,
    e => e[9].data.record_key = first[3].data.record_key,
    e => e[10].data.attempt_count = 1,
    e => e[10].data.record_count = 0,
    e => e[11].data.lifecycle_state = 'failed',
    e => e[11].data.finished_at = shift(e[10].timestamp, -1),
    e => e[11].data.output = second[11].data.output,
    (_, r) => r.trace[1].push(0),
    (_, r) => r.trace = [['first', 1], ['first', 2], ['first', 3],
      ...r.trace.filter(([name, seq]) => name !== 'first' || seq > 3)],
    (_, r) => r.hits[0][2][4] = r.hits[0][2][3] + (first[8].data.duration_ms + 1) * 1000 + 1,
  ]) {
    const copy = structuredClone(actual);
    change(copy.streams.first, copy);
    assert.throws(() => replayParallel(copy));
  }
});

test('A29 supervises descendants that outlive their parent between PID samples', { timeout: 30000 }, () => {
  const probe = grace => JSON.parse(execFileSync('/usr/bin/python3', ['-IB', '-c', `
import json,os,runpy,sys
supervise=runpy.run_path('.github/ci/stability-children.py')['supervise']
cmd="import subprocess;subprocess.Popen(['sleep','0.6'],start_new_session=True)"
result=supervise([sys.executable,'-I','-c',cmd],int(sys.argv[1]))
if not result['empty']:
    os.waitpid(-1,0)
print(json.dumps(result))
`, String(grace)], { timeout: 15000 }));
  const receipt = probe(2000000000);
  assert.equal(replayChildren(receipt, 1).reaped, 1);
  assert.deepEqual(replayChildren(receipt, 1).exits, { 0: 1 });
  assert.throws(() => replayChildren(receipt, receipt.worker_ns + 1));
  const left = probe(0);
  assert.equal(left.empty, false);
  assert.throws(() => replayChildren(left, 1));
  for (const mutate of [v => v.subreaper = false, v => v.exit_code = 1, v => v.checked_ns = v.worker_ns - 1,
    v => v.reaped[0][1] = v.checked_ns + 1, v => v.reaped.push(v.reaped[0]), v => v.reaped[0][0] = v.worker]) {
    const copy = structuredClone(receipt);
    mutate(copy);
    assert.throws(() => replayChildren(copy, 1));
  }
});
