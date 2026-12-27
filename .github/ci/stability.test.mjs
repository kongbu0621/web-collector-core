import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserStep, evaluate, verify } from './report.mjs';
import { execFileSync } from 'node:child_process';
import { replayChildren, replaySamples } from './stability-samples.mjs';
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

test('A29 requires overlapping source requests and both retries to finish', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'parallel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actual = await parallel(root);
  assert.deepEqual(replayParallel(actual), { peak: 2, sources: 2, pages: 4, retries: 2 });
  for (const change of [
    r => r.trace.shift(), r => r.hits[0].pop(), r => r.hits[1][1][2] = 200,
    r => r.hits[0][0][4] = r.hits[1][0][3] - 1,
    r => r.hits[1][2][3] = r.hits[1][1][4] + 499999,
    r => r.streams.second[6].data.error.retryable = false,
    r => r.streams.first[7].timestamp = r.streams.first[5].timestamp,
    r => r.streams.first[11].data.counts.attempts--,
  ]) {
    const copy = structuredClone(actual);
    change(copy);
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
