// Reconstruct a completed CI run from its raw acceptance archive. The
// expected identity and digest come from the run, outside the archive.
import assert from 'node:assert/strict';
import { verifyCheckout } from './checkout.mjs';
import { receiptFrom } from './a07.mjs';
import { sha, withEvidenceFiles } from './evidence.mjs';
import { checkedOutcome, evaluate, renderSummary, verify } from './report.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import policy from './pr21.json' with { type: 'json' };

export function readResult(bytes, { head, run, attempt, event, mode, digest }) {
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(['push', 'pull_request', 'workflow_dispatch'].includes(event));
  assert.ok(['ci', 'stability', 'strict'].includes(mode));
  if (mode !== 'ci') assert.equal(event, 'workflow_dispatch');
  assert.equal(sha(bytes), digest, 'Unexpected report digest');
  const result = decodeJson(bytes, 'result.json', false);
  const { checks, releaseChecks, ci, release, optional, coverage, ...identity } = result;
  assert.deepEqual(identity, { head, run, attempt, event, baseline: policy.baseline, rf4: policy.rf4,
    requireRelease: mode === 'strict' });
  assert.equal(ci, 'PASS', 'CI failed or incomplete. Inspect diagnostics first');
  assert.equal(new Set(checks.map(row => row.id)).size, checks.length);
  assert.ok(checks.every(row => row.status === 'PASS'));
  return result;
}

export function replay(dir, expected) {
  return withEvidenceFiles(dir, (read, group) => reconstruct(dir, expected, read, group));
}

function reconstruct(dir, expected, read, group) {
  const { head, run, attempt } = expected;
  verifyCheckout(head);
  const bytes = read('result.json');
  const result = readResult(bytes, expected);
  // Only the successful step outputs are replayed. Preserve the original
  // command outcomes through the pinned external digest.
  const steps = Object.fromEntries(result.checks.map(({ id, evidence }) =>
    [id, { outcome: 'success', outputs: { sha256: evidence?.reportSha256 } }]));
  const stability = expected.mode !== 'ci';
  const checked = evaluate(steps, verify(dir, head, run, attempt, stability, group), stability, receiptFrom(result));
  const invalid = checked.checks.filter(row => row.status !== 'PASS').map(row => row.id);
  assert.equal(checked.ci, 'PASS', 'Raw evidence failed validation for ' + invalid.join(', '));
  const { ci, release, checks, releaseChecks, optional, coverage } = result;
  assert.deepEqual({ ci, release, checks, releaseChecks, optional, coverage }, checked,
    'Evidence differs from the original report');
  assert.equal(sha(read('result.json')), expected.digest);
  assert.deepEqual(read('summary.md'), Buffer.from(renderSummary(result)));
  verifyCheckout(head);
  return { ...expected, ci: checked.ci, release: checked.release,
    accepted: checkedOutcome(result, result.requireRelease, stability), coverage: checked.coverage };
}

if (import.meta.main) {
  assert.equal(process.argv.length, 9, 'Expected directory, head, run, attempt, event, mode and REPORT_SHA256');
  const [dir, head, run, attempt, event, mode, digest] = process.argv.slice(2);
  const result = replay(dir, { head, run, attempt, event, mode, digest });
  console.log(JSON.stringify(result));
  if (!result.accepted) process.exitCode = 2;
}
