// Validate the complete observer stream independently of the collector.
// Run from a clean checkout after npm run build, with the NDJSON file as the sole argument.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeJson } from './install-browsers.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Match the observer's integer counts, byte sizes and millisecond fields.
// Only seconds and CPU utilization can have a fractional part.
function checkNumber(key, token) {
  if (key !== 'sample_seconds' && key !== 'elapsed_s' && key !== 'peak_cpu_pct')
    assert.ok(!/[.eE]/.test(token), 'Expected integer token for ' + key);
}

// Decode each original byte range. Converting the entire stream to a string
// first would silently replace invalid UTF-8 before checking the evidence.
export function parseObserver(bytes, textOutput = false) {
  // A failed final write can leave a complete JSON object without its LF.
  // Do not let JSON.parse consume a stray CR as ordinary whitespace.
  assert.equal(bytes.at(-1), 10, 'Incomplete observer line: missing final LF');
  const crlf = bytes.at(-2) === 13;
  if (!textOutput) {
    assert.ok(!crlf, 'Expected LF observer output');
    assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), 'Unexpected observer BOM');
  }
  const rows = [];
  let offset = 0;
  while (offset < bytes.length) {
    const newline = bytes.indexOf(10, offset);
    assert.equal(bytes[newline - 1] === 13, crlf, 'Mixed observer line endings');
    const line = bytes.subarray(offset, crlf ? newline - 1 : newline);
    assert.ok(!line.includes(13), 'Unexpected CR inside observer row');
    rows.push(decodeJson(line, 'Observer row ' + (rows.length + 1), textOutput && offset === 0, checkNumber));
    offset = newline + 1;
  }
  return rows;
}

// Earlier observers did not tag their input lists. Identify the writer
// from the actual source bytes, never by the absence of a required file.
const reader = 'scripts/fixture_workload.py';
// These writers counted CPU before reading RSS. A process disappearing
// between those calls could contribute CPU without a live process count.
const partialCpuWriters = new Set([
  'ac9a60cf85f29e1d8ef6fff5a310bf6654631e0172553493de127c135586b3b4', // #19 and #20
  'cb837a9441ae3fe21bb0abfcc7a8c54462dc9c0872df1146d13a1e0ac0135add', // 097128a
]);
const previousInputs = new Map([
  ...Array.from(partialCpuWriters, hash => [hash, []]),
  ['6f664e6f05c7dd2e4ecdf44eb70c98a66acc2fd4ed346a65e6c3edede4c70277', []], // 8adc662
  ['08927f22af8573007652a4dfebeae0e6ab85cfd5b59f3d9446d8770f066bc9e8', [reader]], // 8b7eb7c
  ['24529016e4823e9757374a375ddffb22dcfbe1bcf3dce35acf749772bdaf329f', [reader]], // 4638c42
  ['b992c95670b99525dc9228571ade942046345628e3c497c495e7e2c6fa984321', [reader]], // 25612e4
]);

// Before 4a5a0e4 the text stream could add an initial UTF-8 BOM or
// translate every newline to CRLF. Only known text writers get this allowance.
const textWriters = new Set([
  ...previousInputs.keys(),
  'f0021cdb645e8fa16af776060521429f4b6d5e20786c407a52e909a9b88bbca2', // 035ce0b
  '3639fe04da2cf7350486f2124ecebe870a7161589c173da1f6309ee8ad70d940', // 485536a
]);
const observer = 'scripts/observe-stability.py';

function inputs(writer) {
  const writerHash = sha(writer);
  const extra = previousInputs.get(writerHash) ??
    [reader, 'package.json', 'scripts/verify-stability.mjs', 'scripts/install-browsers.mjs'];
  for (const file of extra) assert.ok(existsSync(file), 'Build or workload input mismatch: missing ' + file);
  const files = [observer, 'scripts/stability.mjs', 'tests/fixture.mjs',
    'browsers.lock.json', 'package-lock.json', 'tsconfig.json', ...extra];
  for (const [dir, ext] of [['src', '.ts'], ['dist', '.js']]) {
    const paths = readdirSync(dir, { recursive: true }).filter(f => f.endsWith(ext));
    assert.ok(paths.length > 0);
    files.push(...paths.map(f => dir + '/' + f.split(sep).join('/')));
  }
  // Read each lock once. Compare its contents and fingerprint from the same bytes.
  const packages = readFileSync('package-lock.json'), browsers = readFileSync('browsers.lock.json');
  const snapshots = new Map([[observer, writer], ['package-lock.json', packages], ['browsers.lock.json', browsers]]);
  // Match Python json.dumps(sort_keys=True) even for non-ASCII filenames.
  // UTF-8 byte order follows Unicode code points. Python escapes each UTF-16
  // unit of non-BMP characters when writing its ASCII JSON representation.
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const hashes = files.map(f => [f, sha(snapshots.get(f) ?? readFileSync(f))]);
  const encoded = JSON.stringify(Object.fromEntries(hashes))
    .replace(/[\x7f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return { digest: sha(encoded), partialCpu: partialCpuWriters.has(writerHash),
    lock: decodeJson(packages, 'Package lock'), platform: decodeJson(browsers, 'Browser lock').platform };
}

const peaks = ['peak_rss', 'peak_processes', 'peak_cpu_pct'];
const fields = new Map([
  ['environment', ['utc', 'smoke', 'inputs', 'os', 'machine', 'cpu', 'logical_cpus', 'memory_bytes', 'psutil', 'sample_seconds']],
  ['window', ['rounds_completed', 'elapsed_s', ...peaks]],
  ['start', ['smoke', 'limits', 'versions', 'platform', 'arch']],
  ['round', ['rounds', 'elapsed_ms', 'pages', 'counts', 'peak', 'node_rss']],
  ['end', ['rounds', 'pages', 'elapsed_ms', 'smoke']],
  ['resources', ['elapsed_s', 'samples', ...peaks, 'observed_processes', 'surviving', 'zombies', 'exit_code',
    'smoke', 'duration_and_pages_met', 'inputs_unchanged', 'checks_ok']],
]);

const windowSamples = 120, sampleMs = 500;
const milliseconds = row => Math.round(row.elapsed_s * 1000);

function verifyWindows(windows, rounds, end, stats, partialCpu) {
  assert.equal(windows.length, Math.floor(stats.samples / windowSamples));
  const tail = stats.samples % windowSamples, span = windowSamples * sampleMs;
  const maxima = { peak_rss: 0, peak_processes: 0, peak_cpu_pct: 0 };

  // Python rounds sample times to 10 ms. Node reports complete milliseconds
  // [m, m+1). Older workloads rounded to nearest: shifting all Node bounds
  // by -0.5 ms leaves the differences unchanged. The latest allowed start
  // is integral here, so adding 0.5 cannot change its sign test below.
  // Bound each clock reading once. Consecutive windows cannot each borrow
  // another 10 ms of rounding slack from the previous one.
  let earliestSample = 0, earliestStart = -Infinity;
  // On the Node clock, a visible round bounds the time of this read
  // and every later read. The 120 sleeps still separate adjacent reads
  // even when the recorded sample times permit different rounding errors.
  let earliestRead = -Infinity;
  for (const [index, window] of windows.entries()) {
    assert.equal(window.type, 'window');
    earliestSample = Math.max(earliestSample + span, milliseconds(window) - 5);
    assert.ok(earliestSample <= milliseconds(window) + 5, 'Insufficient time for sampling');
    const completed = window.rounds_completed;
    assert.ok(Number.isSafeInteger(completed));
    assert.ok(completed >= (windows[index-1]?.rounds_completed ?? 0) && completed <= end.rounds);
    earliestRead += span;
    if (completed) earliestRead = Math.max(earliestRead, rounds[completed - 1].elapsed_ms);
    // The first missing row must be on disk before the following round
    // takes its timestamp, or before the end timestamp for the last round.
    const next = completed < rounds.length ? rounds[completed + 1] ?? end : undefined;
    if (next) {
      const deadline = next.elapsed_ms + 1;
      assert.ok(earliestRead < deadline, 'Window progress cannot fit the required sampling intervals');
      earliestStart = Math.max(earliestStart, earliestSample - deadline);
    }
    if (window.peak_processes === 0) {
      assert.equal(window.peak_rss, 0, 'RSS without an observed process');
      if (!partialCpu) assert.equal(window.peak_cpu_pct, 0, 'CPU without an observed process');
    }
    for (const key of peaks) {
      assert.ok(window[key] <= stats[key], 'Window exceeds global ' + key);
      maxima[key] = Math.max(maxima[key], window[key]);
    }
  }
  // Only an incomplete final window can contribute an unreported peak.
  if (!tail) for (const key of peaks) assert.equal(stats[key], maxima[key], 'Unexplained global ' + key);

  // A progress read is after its sample timestamp but before every sleep
  // in the next window. Propagate the latest possible read backwards from
  // the final partial window. All reads must admit the same Node start.
  const latestEnd = milliseconds(stats) + 5;
  let latestRead = latestEnd - tail * sampleMs, latestStart = latestEnd - end.elapsed_ms;
  assert.ok(earliestSample <= latestRead, 'Insufficient time for final samples');
  for (let i = windows.length - 1; i >= 0; i--) {
    const window = windows[i];
    const last = rounds[window.rounds_completed - 1];
    if (last) latestStart = Math.min(latestStart, latestRead - last.elapsed_ms);
    latestRead = Math.min(latestRead, milliseconds(window) + 5) - span;
  }
  // Startup cannot precede the observer. Each missing row adds a strict lower bound.
  assert.ok(latestStart >= 0 && earliestStart < latestStart,
    'Window progress is inconsistent with round times');
}

export function verifyArchive(bytes) {
  const writer = readFileSync(observer);
  const rows = parseObserver(bytes, textWriters.has(sha(writer)));
  return { rows, report: verifyRows(rows, writer) };
}

export function verify(rows) {
  return verifyRows(rows, readFileSync(observer));
}

function verifyRows(rows, writer) {
  assert.ok(Array.isArray(rows) && rows.length >= 5, 'Incomplete observer stream');
  for (const row of rows) {
    assert.ok(row && typeof row === 'object' && !Array.isArray(row), 'Invalid observer row');
    const expected = fields.get(row.type);
    assert.ok(expected && Object.keys(row).length === expected.length + 1 &&
      expected.every(key => Object.hasOwn(row, key)), 'Unexpected or missing observer fields');
    for (const [key, value] of Object.entries(row)) {
      if (['elapsed_ms', 'elapsed_s', 'rounds', 'pages', 'node_rss', 'peak_processes',
        'observed_processes', 'peak_cpu_pct', 'peak_rss', 'samples'].includes(key)) {
        assert.ok(Number.isFinite(value) && value >= 0, 'Invalid metric ' + key);
        if (key === 'elapsed_s' || key === 'peak_cpu_pct')
          assert.ok(Number.isSafeInteger(Math.round(value * 1000)) && Math.round(value * 100) / 100 === value,
            'Observer reports at most two decimal places for ' + key);
        else
          assert.ok(Number.isSafeInteger(value), 'Expected an integer count, time or byte size for ' + key);
      }
    }
  }
  const env = rows[0], end = rows.at(-2), stats = rows.at(-1);
  const i = rows.findIndex(r => r.type === 'start');
  assert.ok(i > 1, 'Missing windows or workload');
  const windows = rows.slice(1, i), start = rows[i], rounds = rows.slice(i + 1, -2);
  assert.equal(env.type, 'environment');
  const { digest, lock, platform, partialCpu } = inputs(writer);
  assert.equal(env.inputs, digest, 'Build or workload input mismatch');
  assert.equal(env.sample_seconds, sampleMs / 1000);
  assert.match(env.utc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/);
  const instant = Date.parse(env.utc);
  assert.ok(Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 19) === env.utc.slice(0, 19),
    'Invalid observation UTC date');
  for (const value of [env.os, env.machine, env.cpu, env.psutil, start.platform, start.arch])
    assert.ok(typeof value === 'string' && value.trim().length > 0, 'Missing observer or workload identity');
  // Both browser modes require this exact platform at preflight. The
  // verifier itself may be running on a different machine.
  assert.equal(start.platform + '-' + start.arch, platform, 'Workload platform differs from the browser lock');
  assert.ok(Number.isSafeInteger(env.memory_bytes) && env.memory_bytes > 0);
  assert.ok(env.logical_cpus === null || (Number.isSafeInteger(env.logical_cpus) && env.logical_cpus > 0));
  assert.match(start.versions?.node ?? '', /^v24\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
  const versions = { node: start.versions.node };
  for (const name of ['@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio',
    'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax'])
    versions[name] = lock.packages['node_modules/' + name].version;
  assert.deepEqual(start.versions, versions, 'Runtime versions differ from the workload lock');
  assert.equal(end.type, 'end');
  assert.equal(stats.type, 'resources');
  for (const section of [env, start, end, stats]) assert.equal(section.smoke, false);
  for (const key of ['duration_and_pages_met', 'inputs_unchanged', 'checks_ok']) assert.equal(stats[key], true);
  for (const key of ['surviving', 'zombies', 'exit_code']) assert.equal(stats[key], 0);
  assert.deepEqual(start.limits, {concurrency: 3, per_origin_concurrency: 1, max_browsers: 2, max_total_attempts: 12});
  assert.equal(rounds.length, end.rounds);
  assert.equal(end.pages, 12 * rounds.length);
  assert.ok(end.pages >= 200 && end.elapsed_ms >= 7_200_000 && stats.elapsed_s >= 7200);
  assert.ok(Number.isSafeInteger(stats.samples) && stats.samples > 0);
  assert.ok(stats.peak_rss > 0 && stats.peak_cpu_pct > 0);
  assert.ok(stats.observed_processes >= stats.peak_processes && stats.peak_processes > 1);
  for (const [index, round] of rounds.entries()) {
    assert.equal(round.type, 'round');
    assert.equal(round.rounds, index + 1);
    assert.equal(round.pages, 12 * round.rounds);
    assert.deepEqual(round.counts, {http: 4, browser: 4, stealth: 4});
    assert.equal(round.peak, 1);
    assert.ok(round.node_rss > 0);
    assert.ok(round.elapsed_ms > (rounds[index-1]?.elapsed_ms ?? 0) && round.elapsed_ms <= end.elapsed_ms);
    if (index < rounds.length - 1)
      assert.ok(round.pages < 200 || round.elapsed_ms < 7_200_000, 'Workload continued after its stop condition');
  }
  assert.ok(rounds.at(-1).elapsed_ms >= 7_200_000, 'Cleanup cannot satisfy the workload duration');
  verifyWindows(windows, rounds, end, stats, partialCpu);
  const trend = values => {
    const count = Math.floor(values.length / 4);
    assert.ok(count > 0);
    const median = a => {
      a.sort((a, b) => a - b);
      return (a[Math.floor((count-1)/2)] + a[Math.floor(count/2)]) / 2;
    };
    return { quarter_samples: count, first_median: median(values.slice(0, count)), last_median: median(values.slice(-count)) };
  };
  return { structural_checks: 'PASS', rounds: end.rounds, pages: end.pages, elapsed_ms: end.elapsed_ms,
    per_backend: end.rounds * 4, resources: stats, node_rss: trend(rounds.map(r => r.node_rss)),
    window_rss: trend(windows.map(r => r.peak_rss)), window_processes: trend(windows.map(r => r.peak_processes)),
    limits: 'Review trends and provenance separately. Input and consistency checks do not attest to a host or prove no leaks.' };
}

// Node 24.0 and 24.1 predate import.meta.main.
if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  assert.equal(process.argv.length, 3, 'Expected one observer NDJSON file');
  const bytes = readFileSync(process.argv[2]);
  console.log(JSON.stringify({ sha256: sha(bytes), ...verifyArchive(bytes).report }, null, 2));
}
