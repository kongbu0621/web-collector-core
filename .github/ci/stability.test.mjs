import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserStep, evaluate, verify } from './report.mjs';
import { execFileSync } from 'node:child_process';
import { decodeLine, decodeSamples, rawDirectory, readReceipt, readRegular } from './stability-archive.mjs';
import { verifyStability } from './stability.mjs';
import { replayChildren, replayObservation, replayProgress, replaySamples } from './stability-samples.mjs';
import { checkHit, checkSerial } from './stability-pages.mjs';
import { checkParallelTiming, checkSlowReplies, parallel, replayParallel } from './stability-parallel.mjs';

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
  assert.equal(state(true), 'BLOCKED');
  assert.equal(evaluate(steps, checks, true).ci, 'BLOCKED');
  steps.stability = browserStep({ outcome: 'skipped' }, 'skipped');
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

test('A29 replays the exact compact JSON line emitted by each writer', () => {
  const decode = text => decodeLine(Buffer.from(text), 'sample');
  const data = { worker_ns: 7300123456789, reaped: [[42, 1000001, 0]], empty: true, seconds: 0.5 };
  assert.deepEqual(decode(JSON.stringify(data) + '\n'), data);
  for (const token of ['0.0', '0e0', '-0', '1e-500', '9007199254740993'])
    assert.throws(() => decode('{"remaining":' + token + '}\n'));
  for (const text of ['{}', '{}\r\n', '{}\n\n', '{} {}\n', '\uFEFF{}\n', '{"a":2,"a":1}\n', '{ "a":1}\n'])
    assert.throws(() => decode(text));
  assert.throws(() => decode(Buffer.from([0x22, 0xff, 0x22, 10])));
});

test('A29 preserves compact sample lines through the final exit check', () => {
  const rows = [{ index: 0, processes: [[1, 2, 3, 4, 0]] }, { index: 1 }, { exit_code: 0 }];
  const text = rows.map(row => JSON.stringify(row) + '\n').join('');
  const decode = value => decodeSamples(Buffer.from(value));
  assert.deepEqual(decode(text), rows);
  for (const [from, to] of [['"index":0', '"index": 0'], ['4,0', '4,-0'], ['"index":1', '"ind\\u0065x":1'],
    ['"exit_code":0', '"exit_code":-0'], ['"index":1', '"index":0,"index":1'], ['\n', '\r\n']])
    assert.throws(() => decode(text.replace(from, to)));
  assert.throws(() => decode(text.trimEnd()));
});

test('A29 replays the observer CPU interval when initial process reads are incomplete', async t => {
  for (const until of [0, 500, 1500, 2000, 2500]) {
    const dir = await mkdtemp(join(tmpdir(), 'a29-cpu-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const result = JSON.parse(execFileSync('/usr/bin/python3', ['-IB', 'tests/diagnostics/stability-observer.py',
      'smoke-cpu-first', JSON.stringify({ until })], { env: { ...process.env, COLLECTOR_STABILITY_EVIDENCE: dir } }));
    assert.equal(result.status, 0);
    const rows = decodeSamples(await readFile(join(dir, 'samples.ndjson')));
    const stats = { samples: 5, observed_processes: result.seen, peak_rss: result.rss,
      peak_processes: result.peak, peak_cpu_pct: result.cpu, elapsed_s: 2.5 };
    if (until === 2500) {
      assert.throws(() => replaySamples(rows, [], stats)); // Only the root was ever measured.
      continue;
    }
    assert.equal(result.cpu, 20);
    assert.equal(replaySamples(rows, [], stats).peak_fds, 4);
    if (until) {
      const first = rows[until / 500];
      first.cpu += 1000 * first.index; // Charging all CPU to the last half second inflates the peak.
      assert.throws(() => replaySamples(rows, [], { ...stats, peak_cpu_pct: first.cpu / 100 }));
    }
  }
});

test('A29 checks the producer and archived layouts without following links', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a29-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'stability'), raw = join(root, 'raw'), file = join(root, 'stability.json');
  await mkdir(raw, { recursive: true });
  assert.equal(rawDirectory(dir, false), raw);
  assert.throws(() => readReceipt(dir));
  const bytes = Buffer.from('{"attempt":"1"}\n');
  await writeFile(file, bytes);
  assert.deepEqual(readReceipt(dir), bytes);
  assert.throws(() => rawDirectory(dir, false));
  const other = join(root, 'other.json');
  await writeFile(other, bytes);
  assert.throws(() => readReceipt(dir));
  await unlink(other);
  const moved = join(dir, 'moved');
  for (const path of [file, raw, root]) {
    await rename(path, moved);
    await symlink(moved, path, path === file ? 'file' : 'dir');
    assert.throws(() => readReceipt(dir));
    assert.throws(() => readRegular(path));
    await unlink(path);
    await rename(moved, path);
    assert.deepEqual(readReceipt(dir), bytes);
  }
});

test('A29 rejects malformed workflow identities and contradictory receipt fields before replay', () => {
  const head = 'a'.repeat(40);
  const receipt = { inputs: { head, run: '1' }, attempt: '1', npm: '11.0.0', python: 'Python 3.12.0',
    temporary: { remaining: 0, removed: true }, result: {} };
  for (const [sha, run, attempt] of [['ABC', '1', '1'], [head, '01', '1'], [head, '1', '0']]) {
    const matching = { ...receipt, inputs: { head: sha, run }, attempt };
    assert.throws(() => verifyStability(matching, 'unused', sha, run, attempt), assert.AssertionError);
  }
  assert.throws(() => verifyStability({ ...receipt, status: 'FAIL' }, 'unused', head, '1', '1'), assert.AssertionError);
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

test('A29 fits serial permits to both buffered events and successive deadlines', () => {
  // The first attempt can already be running before its start event is
  // delivered. Its permit cannot be reused before that delivery.
  const first = { ready: 5, delivered: 8, result: 10, hit: 17000, duration: 5 };
  const second = { ready: 0, delivered: 11, result: 13, hit: 21500, duration: 3 };
  const run = (a, b) => checkSerial({ lower: 9999, upper: 10001 }, [a, b]);
  run(first, second);
  assert.throws(() => run(first, { ...second, result: 12 }), /Serial attempts/);
  const buffered = { ...first, delivered: 10, duration: 1 };
  run(buffered, second);
  assert.throws(() => run(buffered, { ...second, result: 12 }), /Serial attempts/);
  // The first GET must leave enough time for the next attempt, and the
  // second GET cannot occur before the first attempt can finish.
  assert.throws(() => run(first, { ...second, hit: 19998 }), /cannot fit/);
  assert.throws(() => run({ ...first, result: 11, hit: 21001 }, second), /cannot fit/);
});

test('A29 accounts for every intervening attempt between fixture requests', () => {
  const check = hit => checkSerial({ lower: 9999, upper: 10001 }, [
    { ready: 0, delivered: 1, result: 2, hit: 12000, duration: 0 },
    { ready: 0, delivered: 3, result: 5, hit: 12500, duration: 2 },
    { ready: 0, delivered: 6, result: 8, hit, duration: 0 },
  ]);
  check(14000);
  check(14001);
  assert.throws(() => check(13999), /between requests/);
});

test('A29 carries serial request timing across round boundaries', () => {
  const check = (cut, hit) => {
    const clock = { lower: 9999, upper: 10001 };
    const attempts = [
      { ready: 0, delivered: 1, result: 2, hit: 12999, duration: 0 },
      { ready: 2, delivered: 3, result: 4, hit: 13999, duration: 2 },
      { ready: 4, delivered: 4, result: 6, hit, duration: 0 },
    ];
    checkSerial(clock, attempts.slice(0, cut));
    checkSerial(clock, attempts.slice(cut));
  };
  // The middle attempt needs at least 2 ms regardless of which round
  // contains it. 14998 and 14999 fall in the same trace millisecond.
  for (const cut of [1, 2]) {
    check(cut, 14999);
    check(cut, 15000);
    assert.throws(() => check(cut, 14998), /between requests/);
  }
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

test('A29 distinguishes live, missing and reused PIDs in observer order', () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({ index, at: (index + 1) * 500000000,
    root: 1, new: [], processes: [[1,10,1,1,0]], cpu: 0 }));
  // PID 5 only appears at discovery. PID 2 is missing for one sample,
  // returns with the same identity, then is reused by a different child.
  rows[0].new = [[1,10],[2,10],[5,11],[3,11]];
  rows[0].processes.push([2,10,1,1,0], [3,11,1,1,0]);
  rows[2].processes.push([2,10,1,1,0]);
  rows[3].new = [[2,12]];
  rows[3].processes.push([2,12,1,1,0]);
  rows[4].processes = [];
  for (const row of rows) row.rss = row.count = row.processes.length;
  rows.push({ observed_ns: 2500000000, checked_ns: 4500000000, observed: 5, alive: 0, zombies: 0, exit_code: 0 });
  const stats = { samples: 5, observed_processes: 5, peak_rss: 3, peak_processes: 3, peak_cpu_pct: 0, elapsed_s: 2.5 };
  const run = (d, worker = 4) => replaySamples(d, [], stats, worker);
  assert.equal(run(rows).peak_fds, 3);
  for (const pid of [1, 2, 5]) assert.throws(() => run(rows, pid), /Worker cannot/);
  for (const change of [
    d => d[0].new.reverse(),
    d => d[0].new[2][1] = 9,
    d => d[0].new[2][0] = 1,
    // The missed discovery and the next live entry cannot be two
    // different generations of PID 3 within the same process snapshot.
    d => d[0].new[2] = [3, 10],
    d => d[0].new.splice(1, 3, ...d[0].new.slice(1).reverse()),
    d => d[0].processes.reverse(),
    d => d[3].processes[1][1] = 10,
    d => d[3].new[0][1] = 10,
    d => d[0].processes[2][3] = Number.MAX_SAFE_INTEGER,
  ]) {
    const copy = structuredClone(rows);
    change(copy);
    assert.throws(() => run(copy));
  }
});

test('A29 matches Python round to hundredths at nanosecond boundaries', () => {
  const rows = Array.from({ length: 120 }, (_, index) => ({ index, at: (index + 1) * 500000000,
    root: 1, new: index ? [] : [[1,10],[2,10]], processes: [[1,10,1,1,0],[2,10,1,1,0]],
    rss: 2, count: 2, cpu: 0 }));
  const stats = { samples: 120, observed_processes: 2, peak_rss: 2, peak_processes: 2, peak_cpu_pct: 0 };
  const window = { peak_rss: 2, peak_processes: 2, peak_cpu_pct: 0, elapsed_s: 60.12 };
  rows.at(-1).at = 60125000000;
  const replay = (observed_ns, elapsed_s) => replaySamples([...rows, {
    observed_ns, checked_ns: observed_ns + 2000000000, observed: 2, alive: 0, zombies: 0, exit_code: 0,
  }], [window], { ...stats, elapsed_s });
  for (const [at, expected] of [[61005000000,61.01], [61125000000,61.12], [61375000000,61.38],
    [61625000000,61.62], [61875000000,61.88]]) {
    const down = Math.floor(at / 1e7) / 100, up = Math.ceil(at / 1e7) / 100;
    for (const [ns, value] of [[at - 1, down], [at, expected], [at + 1, up]]) {
      assert.equal(replay(ns, value).observed_ns, ns);
      assert.throws(() => replay(ns, value === down ? up : down), /Observation timestamp/);
    }
  }
  window.elapsed_s = 60.13;
  assert.throws(() => replay(61000000000, 61), /Window timestamp/);
});

test('A29 requires one timeline for sample windows, visible rounds and fixture hits', () => {
  const data = Array.from({ length: 260 }, (_, i) => ({ at: (i + 1) * 500000000 + 200000000 }));
  data.push({ observed_ns: 130400000000 });
  const rounds = [{ latestStart: 10, end: 60000 }, { latestStart: 60001, end: 120002 },
    { latestStart: 120003, end: 130000 }];
  const replay = (counts, lower = 0) => replayProgress(data, counts.map(rounds_completed => ({ rounds_completed })),
    rounds, 130000, { lower });
  // A round is complete but its line may not yet be on disk. Windows
  // [0, 1] and [1, 2] each admit a start, but [0, 2] misses by 1 ns.
  replay([0, 1]);
  replay([1, 2], 197999);
  assert.throws(() => replay([1, 2], 198000), /Progress/);
  assert.throws(() => replay([0, 2]), /Progress/);
  for (const row of data.slice(240, 260)) row.at++;
  replay([0, 2]);
  // At an exact window boundary the read can finish before the exit
  // observation, with no additional sample or sleep.
  data.splice(240, 21, { observed_ns: 120200000001 });
  replayProgress(data, [{ rounds_completed: 0 }, { rounds_completed: 2 }], rounds.slice(0, 2), 120002, { lower: 0 });
});

test('A29 bounds a missing progress row by the next round start to the nanosecond', () => {
  // The workload can start at most 20 ms into observation. Its second
  // round must start strictly before 60008 ms, after writing row one.
  const rounds = [{ latestStart: 1, end: 60000 }, { latestStart: 60007, end: 120000 }];
  const data = Array.from({ length: 240 }, (_, i) => ({ at: (i + 1) * 500000000 + 28000000 }));
  data.push({ observed_ns: 120120000000 });
  const check = n => replayProgress(data, [{ rounds_completed: n }, { rounds_completed: 2 }],
    rounds, 120100, { lower: 19000 });
  check(1);
  assert.throws(() => check(0), /Progress/);
  for (const sample of data.slice(0, 120)) sample.at--;
  check(0);
});

test('A29 drains slow replies in arrival order before either retry request', () => {
  const log = (start, reply, retry) => [['GET', '/slow', 200, start, reply], ['GET', '/retry-once', 503, retry, retry]];
  for (const reverse of [false, true]) {
    const check = (a, b) => checkSlowReplies(reverse ? [b, a] : [a, b]);
    check(log(1, 3, 5), log(2, 4, 6));
    check(log(1, 3, 4), log(2, 3, 5));
    check(log(1, 4, 6), log(1, 3, 4));
    assert.throws(() => check(log(1, 4, 6), log(2, 3, 5)), /arrival order/);
    assert.throws(() => check(log(1, 3, 4), log(2, 5, 6)), /before both/);
    assert.throws(() => check(log(1, 2, 5), log(3, 4, 5)), /overlap/);
  }
});

test('A29 keeps synchronous retry callbacks disjoint including tied microsecond readings', () => {
  const log = (a, b, c, d) => [['GET', '/slow', 200, 1, 2],
    ['GET', '/retry-once', 503, a, b], ['GET', '/retry-once', 200, c, d]];
  for (const reverse of [false, true]) {
    const check = (a, b) => checkSlowReplies(reverse ? [b, a] : [a, b]);
    check(log(3, 4, 8, 10), log(4, 4, 10, 12));
    check(log(3, 4, 8, 10), log(8, 8, 10, 10));
    for (const other of [log(4, 5, 12, 13), log(5, 7, 9, 9), log(9, 11, 12, 13)])
      assert.throws(() => check(log(3, 5, 8, 10), other), /retry callbacks/);
  }
});

test('A29 fits attempt durations between the same source replies, arrivals and worker limits', () => {
  const times = [[1000, 2000], [5000, 6000], [11000, 12000]];
  const check = (durations, elapsed = 11, ns = 12000000, log = times) => checkParallelTiming(
    log.map(([a, b]) => ['GET', '/', 200, a, b]), durations.map(duration_ms => ({ duration_ms })), elapsed, ns);
  check([1, 9, 1]);
  assert.throws(() => check([1, 9, 1], 11, 12000000, [[1000, 2001], ...times.slice(1)]), /arrival/);
  check([5, 1, 1], 12);
  assert.throws(() => check([5, 1, 1]), /source duration/);
  check([1, 1, 7], 12, 13000000);
  assert.throws(() => check([1, 1, 7], 12, 12999999), /worker setup/);
  assert.throws(() => check([1, 1, 7], 11, 13000000), /source duration/);
  check([1, 1, 1], 13, 12000001);
  assert.throws(() => check([1, 1, 1], 13, 12000000), /worker setup/);
});

test('A29 fits parallel fixture arrivals and source budgets to the merged delivery order', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = await parallel(root);
  const events = (name, from, to) => Array.from({ length: to - from + 1 }, (_, i) => [name, i + from]);
  for (const [a, b] of [['first', 'second'], ['second', 'first']]) {
    const copy = structuredClone(probe);
    for (const [i, name] of [a, b].entries()) {
      const stream = copy.streams[name];
      for (const result of [2, 6, 8]) stream[result].data.duration_ms = 1;
      stream[11].data.elapsed_ms = 1000;
      copy.hits[name === 'first' ? 0 : 1].forEach((hit, j) => {
        hit[3] = hit[4] = [10000, 210000 + i * 1000, 711000 + i * 1000][j];
      });
    }
    const run = () => replayParallel(copy);
    const slow = [...events(a, 1, 2), ...events(b, 1, 2)];
    // The peer's HTTP 503 precedes a's final GET, but its first page
    // hasn't even been delivered yet in this order.
    copy.trace = [...slow, ...events(a, 3, 9), ...events(b, 3, 12), ...events(a, 10, 12)];
    assert.throws(run, /delivery order/);
    copy.trace = [...slow, ...events(a, 3, 7), ...events(b, 3, 7), ...events(a, 8, 12), ...events(b, 8, 12)];
    run();
    // The failed reply can coincide with the peer's first retry GET.
    const peer = copy.hits[b === 'first' ? 0 : 1][1];
    peer[3] = peer[4] = 210000;
    run();
    peer[3] = peer[4] = 209999;
    assert.throws(run, /delivery order/);
    peer[3] = peer[4] = 211000;
    // A queued start need not be delivered until after the peer's final result.
    copy.trace = [...slow, ...events(a, 3, 7), ...events(b, 3, 12), ...events(a, 8, 12)];
    run();
    // Both replies fit separately. Reading a's last record after b's
    // terminal event must still fit inside a's source timer.
    copy.streams[b][11].data.elapsed_ms = 1011;
    run();
    copy.streams[b][11].data.elapsed_ms++;
    assert.throws(run, /delivery order/);
  }
});

test('A29 fits both ends of attempt timers around synchronous peer callbacks', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'peer-timer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = await parallel(root);
  for (const [i, a] of ['first', 'second'].entries()) {
    const b = i ? 'first' : 'second';
    const probe = structuredClone(original);
    probe.trace = Array.from({ length: 12 }, (_, k) => [[a, k + 1], [b, k + 1]]).flat();
    function set(name, elapsed, durations, failed, retry) {
      const stream = probe.streams[name];
      stream[11].data.elapsed_ms = elapsed;
      const hits = probe.hits[name === a ? i : 1 - i];
      for (const [k, times] of [[10000, 10000], failed, [retry, retry]].entries()) {
        stream[[2, 6, 8][k]].data.duration_ms = durations[k];
        [hits[k][3], hits[k][4]] = times;
      }
    }
    const run = () => replayParallel(probe);
    for (const delta of [-1, 0, 1]) {
      // a's 250 ms attempt must end between 260000 and 461000 us.
      set(a, 1500, [1, 250, 1], [210000, 210000], 971000);
      set(b, 1500, [1, 250, 1], [211000, 461000 + delta], 962000);
      if (delta > 0) assert.throws(run, /delivery order/);
      else run();
      // a's final attempt must begin between 399000 and 910000 us.
      set(a, 1500, [1, 1, 600], [210000, 210000], 1000000);
      set(b, 2000, [1, 552, 1], [399000 - delta, 950000], 1500000);
      if (delta > 0) assert.throws(run, /delivery order/);
      else run();
    }
  }
});

test('A29 both slow attempts must cover the last synchronous reply', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'slow-pair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = await parallel(root);
  for (const [i, a] of ['first', 'second'].entries()) {
    const b = i ? 'first' : 'second';
    const probe = structuredClone(original);
    const pair = seq => [[a, seq], [b, seq]];
    probe.trace = [...pair(1), ...pair(2), [a, 3], [a, 4], [a, 5], [a, 6], [b, 3], [b, 4], [b, 5], [b, 6],
      [b, 7], [b, 8], [a, 7], [a, 8], ...pair(9), ...pair(10), ...pair(11), ...pair(12)];
    for (const [j, name] of [a, b].entries()) {
      const stream = probe.streams[name];
      for (const k of [2, 6, 8]) stream[k].data.duration_ms = 1;
      stream[11].data.elapsed_ms = 1000;
      const [slow, failed, retry] = probe.hits[j ? 1 - i : i];
      slow[3] = 10000 + j * 1000;
      slow[4] = 11000 + j * 1000;
      failed[3] = failed[4] = 210000 + j * 1000;
      retry[3] = retry[4] = 711000 + j * 1000;
    }
    const run = () => replayParallel(probe);
    const last = probe.hits[1 - i][0];
    // A floored 1 ms duration can span readings 2000 us apart, but not 2001.
    run();
    last[4]++;
    assert.throws(run, /Response longer/);
    // Even if the slow attempt itself fits, the next attempt must wait
    // for the same callback to return. Allow equality at the final GET.
    probe.streams[a][2].data.duration_ms = 2;
    probe.streams[a][6].data.duration_ms = 699;
    assert.throws(run, /next arrival/);
    last[4]--;
    run();
    assert.equal(probe.hits[i][0][4], 11000);
  }
});

test('A29 requires overlapping source requests and both retries to finish', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'parallel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actual = await parallel(root);
  assert.deepEqual(replayParallel(actual), { peak: 2, sources: 2, pages: 4, retries: 2 });
  // Each duration and the overall request span fit independently. The
  // middle attempt must also fit after /slow and before the final GET.
  const copy = structuredClone(actual);
  const [slow, , retry] = copy.hits[0];
  copy.streams.first[11].data.elapsed_ms = 60000;
  copy.streams.first[6].data.duration_ms = Math.floor((retry[3] - slow[4]) / 1000) + 1;
  assert.throws(() => replayParallel(copy), /next arrival/);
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
  const replaceId = id => JSON.parse(JSON.stringify(actual).replaceAll(first[0].run_id, id));
  const uuid = 'abcdef01-2345-4678-9abc-def012345678';
  assert.equal(replayParallel(replaceId(uuid)).retries, 2);
  for (const id of [uuid.toUpperCase(), uuid.replace('-4', '-7'), '00000000-0000-0000-0000-000000000000'])
    assert.throws(() => replayParallel(replaceId(id)), /workload run ID/);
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
