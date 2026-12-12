// Validate the complete observer stream independently of the collector.
// Run from a clean checkout after npm run build, with the NDJSON file as the sole argument.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { sep } from 'node:path';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function inputs() {
  const files = ['scripts/observe-stability.py', 'scripts/stability.mjs', 'tests/fixture.mjs',
    'browsers.lock.json', 'package-lock.json', 'tsconfig.json'];
  for (const [dir, ext] of [['src', '.ts'], ['dist', '.js']]) {
    const paths = readdirSync(dir, { recursive: true }).filter(f => f.endsWith(ext));
    assert.ok(paths.length > 0);
    files.push(...paths.map(f => dir + '/' + f.split(sep).join('/')));
  }
  return sha(JSON.stringify(Object.fromEntries(files.sort().map(f => [f, sha(readFileSync(f))]))));
}

export function verify(rows) {
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (['elapsed_ms', 'elapsed_s', 'rounds', 'pages', 'node_rss', 'peak_processes',
        'observed_processes', 'peak_cpu_pct', 'peak_rss', 'samples'].includes(key)) {
        assert.ok(Number.isFinite(value) && value >= 0, 'Invalid metric ' + key);
      }
    }
  }
  const env = rows[0], end = rows.at(-2), stats = rows.at(-1);
  const i = rows.findIndex(r => r.type === 'start');
  assert.ok(i > 1, 'Missing windows or workload');
  const windows = rows.slice(1, i), start = rows[i], rounds = rows.slice(i + 1, -2);
  assert.equal(env.type, 'environment');
  assert.equal(env.inputs, inputs(), 'Build or workload input mismatch');
  assert.equal(env.sample_seconds, 0.5);
  assert.ok(Number.isFinite(Date.parse(env.utc)));
  assert.equal(end.type, 'end');
  assert.equal(stats.type, 'resources');
  for (const section of [env, start, end, stats]) assert.equal(section.smoke, false);
  for (const key of ['duration_and_pages_met', 'inputs_unchanged', 'checks_ok']) assert.equal(stats[key], true);
  for (const key of ['surviving', 'zombies', 'exit_code']) assert.equal(stats[key], 0);
  assert.deepEqual(start.limits, {concurrency: 3, per_origin_concurrency: 1, max_browsers: 2, max_total_attempts: 12});
  assert.equal(rounds.length, end.rounds);
  assert.equal(end.pages, 12 * rounds.length);
  assert.ok(end.pages >= 200 && end.elapsed_ms >= 7_200_000 && stats.elapsed_s >= 7200);
  assert.ok(stats.elapsed_s * 1000 + 5 >= end.elapsed_ms);
  assert.ok(Number.isSafeInteger(stats.samples) && stats.samples > 0);
  assert.ok(stats.samples * env.sample_seconds <= stats.elapsed_s + 0.01);
  assert.equal(windows.length, Math.floor(stats.samples / 120));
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
  }
  assert.ok(rounds.at(-1).elapsed_ms >= 7_200_000, 'Cleanup cannot satisfy the workload duration');
  for (const [index, window] of windows.entries()) {
    assert.equal(window.type, 'window');
    const gap = window.elapsed_s - (windows[index-1]?.elapsed_s ?? 0);
    assert.ok(gap >= 120 * env.sample_seconds - 0.01 && window.elapsed_s <= stats.elapsed_s);
    assert.ok(Number.isSafeInteger(window.rounds_completed));
    assert.ok(window.rounds_completed >= (windows[index-1]?.rounds_completed ?? 0) && window.rounds_completed <= end.rounds);
    for (const key of ['peak_rss', 'peak_processes', 'peak_cpu_pct']) {
      assert.ok(Number.isFinite(stats[key]) && Number.isFinite(window[key]) && window[key] >= 0 && window[key] <= stats[key]);
    }
  }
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

if (import.meta.main) {
  assert.equal(process.argv.length, 3, 'Expected one observer NDJSON file');
  const bytes = readFileSync(process.argv[2]);
  console.log(JSON.stringify({ sha256: sha(bytes), ...verify(bytes.toString('utf8').trim().split('\n').map(JSON.parse)) }, null, 2));
}
