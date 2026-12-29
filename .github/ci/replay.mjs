// Reconstruct a completed CI run from its raw acceptance archive. The
// expected identity and digest come from the run, outside the archive.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { archiveSnapshot, stagedSnapshot } from './archive.mjs';
import { verifyCheckout } from './checkout.mjs';
import { receiptFrom } from './a07.mjs';
import { decodeResult, sha, withEvidenceFiles } from './evidence.mjs';
import { checkedOutcome, evaluate, renderSummary, verify } from './report.mjs';
import policy from './pr21.json' with { type: 'json' };

// Completed diagnostics and successful runs share the same identity contract.
export function readReport(bytes, { head, run, attempt, event, mode, digest }) {
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.ok(['push', 'pull_request', 'workflow_dispatch'].includes(event));
  assert.ok(['ci', 'stability', 'strict'].includes(mode));
  if (mode !== 'ci') assert.equal(event, 'workflow_dispatch');
  assert.equal(sha(bytes), digest, 'Missing or mismatched report output digest');
  const result = decodeResult(bytes);
  const { checks, releaseChecks, ci, release, optional, coverage, ...identity } = result;
  assert.deepEqual(identity, { head, run, attempt, event, baseline: policy.baseline, rf4: policy.rf4,
    requireRelease: mode === 'strict' });
  assert.equal(new Set(checks.map(row => row.id)).size, checks.length);
  return result;
}

export function readResult(bytes, expected) {
  const result = readReport(bytes, expected);
  assert.equal(result.ci, 'PASS', 'CI failed or incomplete. Inspect diagnostics first');
  assert.ok(result.checks.every(row => row.status === 'PASS'));
  return result;
}

export function replay(directory, expected) {
  return reconstruct(directory, expected, archiveSnapshot);
}

export function replayStaged(directory, expected) {
  return reconstruct(directory, expected, stagedSnapshot);
}

function reconstruct(directory, expected, snapshot) {
  const dir = resolve(directory);
  return withEvidenceFiles(dir, (read, group) => reconstructFiles(dir, expected, snapshot, read, group));
}

function reconstructFiles(dir, expected, snapshot, read, group) {
  const { head, run, attempt } = expected;
  const stability = expected.mode !== 'ci';
  const archive = snapshot(dir, stability);
  verifyCheckout(head);
  const bytes = read('result.json');
  const result = readResult(bytes, expected);
  // Only the successful step outputs are replayed. Preserve the original
  // command outcomes through the pinned external digest.
  const steps = Object.fromEntries(result.checks.map(({ id, evidence }) =>
    [id, { outcome: 'success', outputs: { sha256: evidence?.reportSha256 } }]));
  const checked = evaluate(steps, verify(dir, head, run, attempt, stability, group), stability, receiptFrom(result));
  const invalid = checked.checks.filter(row => row.status !== 'PASS').map(row => row.id);
  assert.equal(checked.ci, 'PASS', 'Raw evidence failed validation for ' + invalid.join(', '));
  const { ci, release, checks, releaseChecks, optional, coverage } = result;
  assert.deepEqual({ ci, release, checks, releaseChecks, optional, coverage }, checked,
    'Evidence differs from the original report');
  assert.equal(sha(read('result.json')), expected.digest);
  assert.deepEqual(read('summary.md'), Buffer.from(renderSummary(result)));
  assert.deepEqual(snapshot(dir, stability), archive, 'Archive changed during replay');
  verifyCheckout(head);
  return { ...expected, archiveScope: archive.scope, ci: checked.ci, release: checked.release,
    accepted: checkedOutcome(result, result.requireRelease, stability), coverage: checked.coverage };
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 9);
    const [dir, head, run, attempt, event, mode, digest] = process.argv.slice(2);
    const result = replay(dir, { head, run, attempt, event, mode, digest });
    console.log(JSON.stringify(result));
    if (!result.accepted) process.exitCode = 2;
  } catch {
    console.error('Could not verify the acceptance archive.');
    process.exitCode = 1;
  }
}
