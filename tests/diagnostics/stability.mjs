// Use only an actual complete observer stream. Modify independent in-memory copies
// to check that inconsistent reports fail. No fixture is published as an observation.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { verifyArchive, verify } from '../../scripts/verify-stability.mjs';

assert.equal(process.argv.length, 3);
const bytes = readFileSync(process.argv[2]);
const { rows, report } = verifyArchive(bytes);
assert.equal(report.structural_checks, 'PASS');
const rejected = [];
// These failures disappear after JSON decoding. Exercise the archive entry point.
assert.throws(() => verifyArchive(bytes.subarray(0, -1)), /missing final LF/);
rejected.push('missing_final_lf');
const second = bytes.indexOf(10) + 1;
const stray = Buffer.concat([bytes.subarray(0, second), Buffer.from('\r'), bytes.subarray(second)]);
assert.throws(() => verifyArchive(stray), /Unexpected CR inside/);
rejected.push('embedded_cr');
const start = rows => rows.find(r => r.type === 'start');
function unexplainedPeak(rows, key) {
  const stats = rows.at(-1);
  stats.samples -= stats.samples % 120;
  stats[key] = Math.ceil(stats[key]) + 1;
  stats.observed_processes = Math.max(stats.observed_processes, stats.peak_processes);
}
for (const [name, mutate] of Object.entries({
  smoke: r => { r[0].smoke = true; },
  conflicting_smoke: r => { r[1].smoke = true; },
  different_inputs: r => { r[0].inputs = 'other'; },
  missing_platform: r => { delete start(r).platform; },
  wrong_platform: r => { start(r).platform += '-other'; },
  wrong_arch: r => { start(r).arch += '-other'; },
  numeric_date: r => { r[0].utc = 0; },
  invalid_date: r => { r[0].utc = '2026-02-31T12:00:00+00:00'; },
  missing_cpu: r => { delete r[0].cpu; },
  missing_cpu_count: r => { delete r[0].logical_cpus; },
  missing_versions: r => { delete start(r).versions; },
  wrong_engine_version: r => { start(r).versions.playwright = '0.0.0'; },
  missing_native_storage: r => { delete start(r).versions['@crawlee/fs-storage-native']; },
  wrong_sqlite_version: r => { start(r).versions['better-sqlite3'] = 'unavailable'; },
  wrong_parser_version: r => { start(r).versions.cheerio = 'unavailable'; },
  fractional_processes: r => { r.at(-1).observed_processes += 0.5; },
  fractional_bytes: r => { r.at(-3).node_rss += 0.5; },
  impossible_early_rounds: r => {
    // Even the first read must finish before the next 120 sleeps.
    // A delayed observer could otherwise already see every round.
    r[1].elapsed_s = 60;
    r[2].elapsed_s = 120;
    for (const w of r.filter(s => s.type === 'window')) w.rounds_completed = r.at(-2).rounds;
  },
  missing_window_progress: r => {
    // With a long final delay, every full window could precede round one.
    // End on a full window and include any peaks from the original tail.
    const windows = r.filter(s => s.type === 'window'), stats = r.at(-1);
    for (const w of windows) w.rounds_completed = 0;
    stats.samples = windows.length * 120;
    for (const key of ['elapsed_s', 'peak_rss', 'peak_processes', 'peak_cpu_pct'])
      windows.at(-1)[key] = stats[key];
  },
  missing_sample_window: r => { r.splice(1, 1); },
  regressed_time: r => { r[2].elapsed_s = 1; },
  impossible_clock_precision: r => { r[1].elapsed_s += 0.001; },
  missing_round: r => { r.splice(-3, 1); },
  backend_loss: r => { r.at(-3).counts.stealth--; },
  count_drift: r => { r.at(-2).pages++; },
  short_run: r => { r.at(-2).elapsed_ms = 7199999; },
  short_observation: r => { r.at(-1).elapsed_s = 7199; },
  missing_peak: r => { delete r.at(-1).peak_rss; },
  impossible_peak: r => { r[1].peak_cpu_pct = r.at(-1).peak_cpu_pct + 1; },
  unexplained_cpu: r => unexplainedPeak(r, 'peak_cpu_pct'),
  unexplained_rss: r => unexplainedPeak(r, 'peak_rss'),
  unexplained_processes: r => unexplainedPeak(r, 'peak_processes'),
  rss_without_process: r => { r[1].peak_processes = 0; r[1].peak_rss = 1; },
  live_child: r => { r.at(-1).surviving = 1; },
  zombie: r => { r.at(-1).zombies = 1; },
  nonzero_exit: r => { r.at(-1).exit_code = 1; },
  incomplete: r => { r.pop(); },
})) {
  const copy = structuredClone(rows);
  mutate(copy);
  const progress = name === 'impossible_early_rounds' || name === 'missing_window_progress';
  assert.throws(() => verify(copy), progress ? /Window progress/ : assert.AssertionError, name);
  rejected.push(name);
}
console.log(JSON.stringify({ status: 'PASS', rejected }));
