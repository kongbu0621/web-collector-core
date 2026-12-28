// The observer reports a window every 120 samples. Recompute live totals,
// the CPU deltas of each PID + start time and the incomplete final window.
import assert from 'node:assert/strict';

function integer(n, minimum = 0) {
  assert.ok(Number.isSafeInteger(n) && n >= minimum);
  return n;
}
function identity(pid, birth) { return integer(pid, 1) + '/' + integer(birth, 1); }

function trend(values) {
  const n = Math.floor(values.length / 4);
  assert.ok(n > 0);
  function median(nums) {
    nums.sort((a, b) => a - b);
    return (nums[(n - 1) >> 1] + nums[n >> 1]) / 2;
  }
  return { quarter_samples: n, first_median: median(values.slice(0, n)), last_median: median(values.slice(-n)) };
}

export function checkTrends(report, samples) {
  const { peak_processes, peak_rss, samples: n } = report.resources;
  const windows = Math.floor(n / 120);
  // The root is mandatory in every sample except the last one.
  const rootQuarter = samples.root_fds.quarter_samples;
  assert.ok(rootQuarter === Math.floor(n / 4) || rootQuarter === Math.floor((n - 1) / 4));
  assert.equal(samples.tree_fds.quarter_samples, Math.floor(n / 4));
  assert.equal(report.node_rss.quarter_samples, Math.floor(report.rounds / 4));
  for (const trend of [report.window_rss, report.window_processes])
    assert.equal(trend.quarter_samples, Math.floor(windows / 4));
  // Flag material sustained changes for investigation. These review triggers
  // are additional to process exit, file removal and per-page checks.
  for (const [name, values, allowance, peak] of [
    ['workload RSS', report.node_rss, 64 * 1024 * 1024, Infinity],
    ['tree RSS', report.window_rss, 256 * 1024 * 1024, peak_rss],
    ['tree processes', report.window_processes, 2, peak_processes],
    ['workload descriptors', samples.root_fds, 4, samples.peak_fds],
    ['tree descriptors', samples.tree_fds, 64, samples.peak_fds],
  ]) {
    assert.ok(Number.isSafeInteger(values.quarter_samples) && values.quarter_samples > 0);
    for (const n of [values.first_median, values.last_median]) assert.ok(Number.isFinite(n) && n >= 0 && n <= peak);
    assert.ok(values.last_median - values.first_median <= allowance, 'Review growth in ' + name);
  }
}

export function replaySamples(data, windows, stats) {
  assert.equal(data.length, stats.samples + 1);
  const newPeak = () => ({ rss: 0, processes: 0, cpu: 0, descriptors: 0 });
  const all = newPeak(), seen = new Set(), history = new Map(), fds = [], totals = [];
  let prior = 0, peak = newPeak(), root, rootKey;
  for (let i = 0; i < stats.samples; i++) {
    const sample = data[i];
    assert.deepEqual(Object.keys(sample).sort(), ['at', 'count', 'cpu', 'index', 'new', 'processes', 'root', 'rss']);
    assert.equal(sample.index, i);
    const time = integer(sample.at, prior + 500000000);
    assert.ok(time - prior < 5000000000, 'Resource observation gap');
    root ??= integer(sample.root, 1);
    assert.equal(sample.root, root);
    for (const pair of sample.new) {
      assert.equal(pair.length, 2);
      const key = identity(...pair);
      assert.ok(!seen.has(key));
      seen.add(key);
    }
    let rss = 0, cpu = 0, descriptors = 0;
    const active = new Set();
    for (const entry of sample.processes) {
      assert.equal(entry.length, 5);
      const [pid, birth, bytes, handles, used] = entry;
      const key = identity(pid, birth);
      assert.ok(seen.has(key) && !active.has(pid));
      active.add(pid);
      rss += integer(bytes);
      descriptors += integer(handles);
      const [then, previous] = history.get(key) ?? [prior, 0];
      integer(used, previous);
      cpu += (used - previous) * 1000 / (time - then);
      history.set(key, [time, used]);
      if (pid === root) {
        rootKey ??= key;
        assert.equal(key, rootKey);
        fds.push(handles);
      }
    }
    if (i !== stats.samples - 1) assert.ok(active.has(root), 'Workload process not observed');
    assert.equal(sample.count, active.size);
    assert.equal(sample.rss, rss);
    // Python rounds the combined CPU percentage to 2 decimal places.
    assert.ok(Math.abs(integer(sample.cpu) - cpu * 10000) <= 0.500001);
    for (const summary of [all, peak]) {
      summary.rss = Math.max(summary.rss, rss);
      summary.processes = Math.max(summary.processes, active.size);
      summary.cpu = Math.max(summary.cpu, sample.cpu);
      summary.descriptors = Math.max(summary.descriptors, descriptors);
    }
    totals.push(descriptors);
    if ((i + 1) % 120 === 0) {
      const window = windows[(i + 1) / 120 - 1];
      assert.equal(window.peak_rss, peak.rss);
      assert.equal(window.peak_processes, peak.processes);
      assert.equal(window.peak_cpu_pct, peak.cpu / 100);
      assert.ok(Math.abs(time / 1e9 - window.elapsed_s) <= 0.005001);
      peak = newPeak();
    }
    prior = time;
  }
  assert.equal(windows.length, Math.floor(stats.samples / 120));
  assert.equal(stats.peak_rss, all.rss);
  assert.equal(stats.peak_processes, all.processes);
  assert.equal(stats.peak_cpu_pct, all.cpu / 100);
  assert.ok(all.descriptors > 0);
  assert.equal(stats.observed_processes, seen.size);
  assert.equal(history.size > 1, true);
  const { observed_ns, checked_ns } = data.at(-1);
  integer(observed_ns, prior);
  integer(checked_ns, observed_ns + 2000000000);
  assert.ok(Math.abs(observed_ns / 1e9 - stats.elapsed_s) <= 0.005001);
  assert.deepEqual(data.at(-1), { observed_ns, checked_ns, observed: seen.size, alive: 0, zombies: 0, exit_code: 0 });
  return { peak_fds: all.descriptors, root_fds: trend(fds), tree_fds: trend(totals), observed_ns };
}

export function replayChildren(log, observedNs) {
  const { worker, worker_ns, checked_ns, reaped } = log;
  assert.deepEqual(log, { subreaper: true, worker, exit_code: 0, worker_ns, checked_ns, reaped, empty: true });
  integer(worker, 1);
  integer(worker_ns, integer(observedNs, 1));
  integer(checked_ns, worker_ns);
  assert.ok(Array.isArray(reaped));
  let prior = 0;
  const exits = {};
  for (const row of reaped) {
    assert.ok(Array.isArray(row) && row.length === 3);
    const [pid, at, code] = row;
    assert.notEqual(integer(pid, 1), worker);
    prior = integer(at, prior + 1);
    assert.ok(at <= checked_ns);
    assert.ok(integer(code, -64) <= 255);
    exits[code] = (exits[code] ?? 0) + 1;
  }
  return { reaped: reaped.length, exits, worker_ns, checked_ns, empty: true };
}
