import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha } from './evidence.mjs';
import { checkedOutcome, renderSummary, requiresEvidence, verify } from './report.mjs';
import { verifyCheckout } from './checkout.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import policy from './pr21.json' with { type: 'json' };

// The upload also runs on failure to retain partial diagnostics. Its success
// alone says nothing about whether this attempt finished evaluating the checks.
export function verifiedSummary(dir, env) {
  const validators = verify(dir, env.GITHUB_SHA, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT,
    env.INCLUDE_STABILITY === 'true');
  return checkPublication(dir, env, validators);
}

export function checkPublication(dir, env, validators, recheck = verifyCheckout) {
  assert.equal(env.ARCHIVE_OUTCOME, 'success', 'Evidence upload failed');
  const prefix = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY +
    '/actions/runs/' + env.GITHUB_RUN_ID + '/artifacts/';
  assert.match(env.ARCHIVE_ID, /^[1-9]\d*$/, 'Missing archive ID');
  assert.equal(env.ARCHIVE_URL, prefix + env.ARCHIVE_ID, 'Wrong workflow run or archive link');

  const bytes = readFileSync(join(dir, 'result.json'));
  assert.equal(sha(bytes), env.REPORT_SHA256, 'Missing or mismatched report output');
  const result = decodeJson(bytes, 'result.json', false);
  assert.equal(result.baseline, policy.baseline);
  assert.equal(result.rf4, policy.rf4);
  assert.equal(result.head, env.GITHUB_SHA);
  assert.equal(result.run, env.GITHUB_RUN_ID);
  assert.equal(result.attempt, env.GITHUB_RUN_ATTEMPT);
  assert.equal(result.event, env.GITHUB_EVENT_NAME);
  assert.ok(['true', 'false'].includes(env.REQUIRE_RELEASE));
  assert.ok(['true', 'false'].includes(env.INCLUDE_STABILITY));
  assert.equal(result.requireRelease, env.REQUIRE_RELEASE === 'true');
  const source = practiceCheck(result.checks, env.A07_RECEIPT ?? '');
  assert.ok(receiptFrom(result) === (source.receipt ?? ''), 'A07 workflow input differs from the report');
  const accepted = checkedOutcome(result, result.requireRelease, env.INCLUDE_STABILITY === 'true');
  assert.equal(env.REPORT_OUTCOME, accepted ? 'success' : 'failure',
    'Unexpected report step outcome');
  // A report digest alone cannot detect lost or replaced measurements between
  // evaluation and upload. Replay from the independent browser job outputs.
  const network = result.checks.find(c => c.id === 'network');
  if (network.status === 'PASS') {
    assert.ok([env.BROWSER_OUTCOME, env.REGRESSION_OUTCOME, env.NETWORK_OUTCOME].every(s => s === 'success'),
      'Missing or unsuccessful A28 producer');
    const proof = validators.network({
      sha256: env.NETWORK_SHA256, browserSha256: env.BROWSER_SHA256,
    });
    assert.deepEqual(proof, network.evidence, 'A28 evidence differs from the measured workload');
  }
  const markdown = renderSummary(result);
  assert.equal(readFileSync(join(dir, 'summary.md'), 'utf8'), markdown, 'Summary differs from report');
  // The tables also show checks without a numeric headline. Revalidate
  // every file-backed pass, even in a failed workflow or a manual long run.
  for (const { id, status, evidence } of result.checks) {
    if (status !== 'PASS' || id === 'network' || !requiresEvidence(id)) continue;
    if (id === 'browsers') {
      assert.equal(env.BROWSER_OUTCOME, 'success');
      assert.equal(env.REGRESSION_OUTCOME, 'success');
      assert.equal(evidence.reportSha256, env.BROWSER_SHA256, 'Unexpected browser job digest');
    }
    try {
      const proof = validators[id]({ sha256: evidence.reportSha256 });
      assert.deepEqual(proof, evidence);
    } catch {
      // Parser errors and assertion diffs may contain untrusted artifact text.
      throw new Error('Cannot reproduce ' + id + ' evidence for the summary');
    }
  }
  if (result.checks.find(c => c.id === 'inputs').status === 'PASS') recheck(result.head);
  return markdown + '[Download acceptance evidence](' + env.ARCHIVE_URL + ')\n';
}

if (import.meta.main) {
  try {
    const summary = verifiedSummary('artifacts/ci', process.env);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch {
    // Parsing and assertion errors can quote the contents of a damaged report.
    console.error('Could not verify or write the acceptance summary.');
    process.exitCode = 1;
  }
}
