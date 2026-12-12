// Use only an actual complete observer stream. Modify independent in-memory copies
// to check that inconsistent reports fail. No fixture is published as an observation.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { verify } from '../../scripts/verify-stability.mjs';

assert.equal(process.argv.length, 3);
const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
assert.equal(verify(rows).structural_checks, 'PASS');
const rejected = [];
for (const [name, mutate] of Object.entries({
  smoke: r => { r[0].smoke = true; },
  different_inputs: r => { r[0].inputs = 'other'; },
  missing_sample_window: r => { r.splice(1, 1); },
  regressed_time: r => { r[2].elapsed_s = 1; },
  missing_round: r => { r.splice(-3, 1); },
  backend_loss: r => { r.at(-3).counts.stealth--; },
  count_drift: r => { r.at(-2).pages++; },
  short_run: r => { r.at(-2).elapsed_ms = 7199999; },
  short_observation: r => { r.at(-1).elapsed_s = 7199; },
  missing_peak: r => { delete r.at(-1).peak_rss; },
  impossible_peak: r => { r[1].peak_cpu_pct = r.at(-1).peak_cpu_pct + 1; },
  live_child: r => { r.at(-1).surviving = 1; },
  zombie: r => { r.at(-1).zombies = 1; },
  nonzero_exit: r => { r.at(-1).exit_code = 1; },
  incomplete: r => { r.pop(); },
})) {
  const copy = structuredClone(rows);
  mutate(copy);
  assert.throws(() => verify(copy), assert.AssertionError, name);
  rejected.push(name);
}
console.log(JSON.stringify({ status: 'PASS', rejected }));
