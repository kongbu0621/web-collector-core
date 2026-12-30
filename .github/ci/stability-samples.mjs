// The observer reports a window every 120 samples. Recompute live totals,
// the CPU deltas of each PID + start time and the incomplete final window.
import assert from 'node:assert/strict';

function integer(n, minimum = 0) {
  assert.ok(Number.isSafeInteger(n) && n >= minimum);
  return n;
}
function identity(pid, birth) { return integer(pid, 1) + '/' + integer(birth, 1); }
const maxGapNs = 5_000_000_000;
const sampleNs = 500_000_000;
const windowSize = 120;

// Match Python round(ns / 1e9, 2) on the same binary64 value. toFixed
// rounds halfway up. The only exact halfway values needing a correction
// are .125 and .625 seconds, where Python rounds down to an even digit.
function seconds(ns) {
  const value = ns / 1e9;
  return value % 0.5 === 0.125 ? Math.floor(value * 100) / 100 : Number(value.toFixed(2));
}

// Necessary bounds from replaySamples and replayProgress. Each sample
// follows a sleep. The exit tail has no minimum, but the same strict cap.
export function checkObservationSpan(report, { observed_ns }) {
  const { samples, elapsed_s } = report.resources;
  assert.equal(elapsed_s, seconds(observed_ns), 'Observation timestamp mismatch');
  assert.ok(observed_ns >= samples * sampleNs && observed_ns <= (samples + 1) * (maxGapNs - 1),
    'Sample count cannot cover observation');
  // A nonempty request trace requires a strictly positive clock offset.
  assert.ok(observed_ns > report.elapsed_ms * 1_000_000, 'Observation must include workload startup');
}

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
  const windows = Math.floor(n / windowSize);
  // The root is mandatory in every sample except the last one.
  const rootQuarter = samples.root_fds.quarter_samples;
  assert.ok(rootQuarter === Math.floor(n / 4) || rootQuarter === Math.floor((n - 1) / 4));
  assert.equal(samples.tree_fds.quarter_samples, Math.floor(n / 4));
  assert.equal(report.node_rss.quarter_samples, Math.floor(report.rounds / 4));
  for (const trend of [report.window_rss, report.window_processes])
    assert.equal(trend.quarter_samples, Math.floor(windows / 4));
  // Flag material sustained changes for investigation. These review triggers
  // are additional to process exit, file removal and per-page checks.
  for (const [name, values, allowance, peak, minimum = 0] of [
    ['workload RSS', report.node_rss, 64 * 1024 * 1024, Infinity, 1],
    ['tree RSS', report.window_rss, 256 * 1024 * 1024, peak_rss],
    ['tree processes', report.window_processes, 2, peak_processes, 1],
    ['workload descriptors', samples.root_fds, 4, samples.peak_fds],
    ['tree descriptors', samples.tree_fds, 64, samples.peak_fds],
  ]) {
    assert.deepEqual(Object.keys(values).sort(), ['first_median', 'last_median', 'quarter_samples']);
    integer(values.quarter_samples, 1);
    for (const value of [values.first_median, values.last_median]) {
      assert.ok(Number.isFinite(value) && value >= minimum && value <= peak);
      assert.ok(Number.isSafeInteger(value) ||
        (values.quarter_samples % 2 === 0 && Number.isSafeInteger(value * 2)), 'Invalid median for ' + name);
    }
    assert.ok(values.last_median - values.first_median <= allowance, 'Review growth in ' + name);
  }
  const { root_fds: root, tree_fds: tree, peak_fds: peak } = samples;
  // Each paired tree reading includes the root. For an even population
  // the two middle values sum to twice the median and lie in [0, peak].
  if (rootQuarter < tree.quarter_samples) {
    // A missing final root leaves one extra tree reading in each quarter.
    // The lower middle root still cannot exceed the upper middle tree.
    for (const key of ['first_median', 'last_median']) {
      if (rootQuarter % 2) assert.ok(root[key] <= 2 * tree[key]);
      else assert.ok(2 * root[key] - peak <= tree[key]);
    }
  } else {
    assert.ok(root.first_median <= tree.first_median);
    if (rootQuarter > Math.floor((n - 1) / 4)) assert.ok(root.last_median <= tree.last_median);
    // Equal lengths can still conceal a shift by one final sample. In an
    // even quarter the two middle ranks still overlap after that shift.
    else if (rootQuarter % 2 === 0) assert.ok(2 * root.last_median - peak <= 2 * tree.last_median);
  }
}

export function replaySamples(data, windows, stats, worker) {
  assert.equal(data.length, stats.samples + 1);
  const newPeak = () => ({ rss: 0, processes: 0, cpu: 0, descriptors: 0 });
  const all = newPeak(), latest = new Map(), history = new Map(), fds = [], totals = [];
  const root = integer(data[0].root, 1);
  const [first, born] = data[0].new[0];
  assert.equal(first, root, 'Root must be discovered first');
  let prior = 0, peak = newPeak(), observed = 0;
  for (let i = 0; i < stats.samples; i++) {
    const sample = data[i];
    assert.deepEqual(Object.keys(sample).sort(), ['at', 'count', 'cpu', 'index', 'new', 'processes', 'root', 'rss']);
    assert.equal(sample.index, i);
    const time = integer(sample.at, prior + sampleNs);
    assert.ok(time - prior < maxGapNs, 'Resource observation gap');
    assert.equal(sample.root, root);
    assert.ok(Array.isArray(sample.new) && Array.isArray(sample.processes), 'Expected PID lists');
    const discovered = new Map();
    for (const pair of sample.new) {
      assert.ok(Array.isArray(pair) && pair.length === 2);
      const [pid, birth] = pair;
      identity(pid, birth);
      assert.notEqual(pid, worker, 'Worker cannot be a workload descendant');
      assert.ok(birth >= born, 'Process predates workload root');
      if (pid === root) assert.equal(birth, born, 'Workload root changed identity');
      // psutil enumerates a single PID tree per sample. Reuse is possible
      // between snapshots, never twice in one discovery list.
      assert.ok(!discovered.has(pid), 'Repeated PID in one sample');
      assert.ok(birth > (latest.get(pid)?.birth ?? 0), 'Duplicate or stale PID identity');
      // The observer starts the CPU interval before attempting the first
      // read. Discovery alone must not count as a complete reading.
      latest.set(pid, { birth, since: prior });
      discovered.set(pid, observed++);
    }
    let rss = 0, cpu = 0, descriptors = 0, lastNew = -1;
    const active = new Set();
    for (const entry of sample.processes) {
      assert.ok(Array.isArray(entry) && entry.length === 5);
      const [pid, birth, bytes, handles, used] = entry;
      const key = identity(pid, birth);
      const initial = latest.get(pid);
      assert.ok(initial?.birth === birth && !active.has(pid), 'Unknown or stale live PID');
      if (pid === root) assert.equal(active.size, 0, 'Root must be sampled first');
      // The observer appends both lists in one pass. A zombie or an
      // incomplete reading can appear only in the discovery list.
      if (discovered.has(pid)) {
        const position = discovered.get(pid);
        assert.ok(position > lastNew, 'Process discovery order differs from sampling order');
        lastNew = position;
      }
      active.add(pid);
      rss += integer(bytes);
      descriptors += integer(handles);
      const [then, previous] = history.get(key) ?? [initial.since, 0];
      integer(used, previous);
      cpu += (used - previous) * 1000 / (time - then);
      history.set(key, [time, used]);
      if (pid === root) fds.push(handles);
    }
    if (i !== stats.samples - 1) assert.ok(active.has(root), 'Workload process not observed');
    assert.equal(sample.count, active.size);
    assert.equal(sample.rss, integer(rss));
    integer(descriptors);
    // Python rounds the combined CPU percentage to 2 decimal places.
    assert.ok(Math.abs(integer(sample.cpu) - cpu * 10000) <= 0.500001);
    for (const summary of [all, peak]) {
      summary.rss = Math.max(summary.rss, rss);
      summary.processes = Math.max(summary.processes, active.size);
      summary.cpu = Math.max(summary.cpu, sample.cpu);
      summary.descriptors = Math.max(summary.descriptors, descriptors);
    }
    totals.push(descriptors);
    if ((i + 1) % windowSize === 0) {
      const window = windows[(i + 1) / windowSize - 1];
      assert.equal(window.peak_rss, peak.rss);
      assert.equal(window.peak_processes, peak.processes);
      assert.equal(window.peak_cpu_pct, peak.cpu / 100);
      assert.equal(window.elapsed_s, seconds(time), 'Window timestamp mismatch');
      peak = newPeak();
    }
    prior = time;
  }
  assert.equal(windows.length, Math.floor(stats.samples / windowSize));
  assert.equal(stats.peak_rss, all.rss);
  assert.equal(stats.peak_processes, all.processes);
  assert.equal(stats.peak_cpu_pct, all.cpu / 100);
  assert.ok(all.descriptors > 0);
  assert.equal(stats.observed_processes, observed);
  assert.equal(history.size > 1, true);
  const { observed_ns, checked_ns } = data.at(-1);
  integer(observed_ns, prior);
  assert.ok(observed_ns - prior < maxGapNs, 'Resource observation gap at exit');
  integer(checked_ns, observed_ns + 2000000000);
  assert.equal(stats.elapsed_s, seconds(observed_ns), 'Observation timestamp mismatch');
  assert.deepEqual(data.at(-1), { observed_ns, checked_ns, observed, alive: 0, zombies: 0, exit_code: 0 });
  return { peak_fds: all.descriptors, root_fds: trend(fds), tree_fds: trend(totals), observed_ns };
}

// These are nested durations. The rounded elapsed_s in the resource
// summary cannot resolve a workload that exceeds observation by 1 ms.
export function replayObservation(data, windows, report, log) {
  const samples = replaySamples(data, windows, report.resources, log.worker);
  const startupNs = samples.observed_ns - report.elapsed_ms * 1_000_000;
  assert.ok(startupNs >= 0, 'Observation must cover the complete workload');
  const children = replayChildren(log, data.at(-1).checked_ns);
  // The observer starts before launching Node. Only the time outside
  // the timed workload can account for its performance clock origin.
  const clock = { upper: startupNs / 1000 };
  const setupNs = children.worker_ns - data.at(-1).checked_ns;
  return { samples, children, clock, setupNs };
}

// A progress read occurs after the current sample and before the next
// half-second sleep. All windows must admit one workload start time.
export function replayProgress(data, windows, rounds, elapsedMs, clock) {
  // The Node performance clock starts after observation begins. The
  // fixture's lower bound in whole microseconds is exclusive.
  let earliest = clock.lower * 1000 + 1;
  let latest = data.at(-1).observed_ns - elapsedMs * 1_000_000;
  for (const [i, window] of windows.entries()) {
    const n = window.rounds_completed;
    const next = (i + 1) * windowSize;
    const after = data[next - 1].at;
    const before = next === data.length - 1 ? data[next].observed_ns : data[next].at - sampleNs;
    if (n > 0) latest = Math.min(latest, before - rounds[n - 1].end * 1_000_000);
    if (n < rounds.length) {
      // Row n (zero-based) must be written before the following round
      // starts, even when its first event is delayed. Only the final
      // row can still be pending until the workload end marker.
      const deadline = n + 1 < rounds.length ? rounds[n + 1].latestStart : elapsedMs;
      earliest = Math.max(earliest, after - (deadline + 1) * 1_000_000 + 1);
    }
    assert.ok(earliest <= latest, 'Progress contradicts sample times or event trace');
  }
}

export function replayChildren(log, observerCheckedNs) {
  const { worker, worker_ns, checked_ns, reaped } = log;
  assert.deepEqual(log, { subreaper: true, worker, exit_code: 0, worker_ns, checked_ns, reaped, empty: true });
  integer(worker, 1);
  // The worker waits for the observer, including its post-exit PID checks.
  integer(worker_ns, integer(observerCheckedNs, 1));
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
