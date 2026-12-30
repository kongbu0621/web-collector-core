import { checkUpload } from './workflow-receipt.mjs';
import assert from 'node:assert/strict';
import { withEvidenceFiles } from './evidence.mjs';
import { appendFileSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { verifyCheckout } from './checkout.mjs';
import { checkedOutcome, checkWorkflowChecks, renderSummary, requiresEvidence, validatorOutputs, verify,
  workflowSteps } from './report.mjs';
import { diagnosticSnapshot, stagedSnapshot } from './archive.mjs';
import { readReport, replayStaged } from './replay.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';

// The upload also runs on failure to retain partial diagnostics. Its success
// alone says nothing about whether this attempt finished evaluating the checks.
export function verifiedSummary(directory, env) {
  const dir = resolve(directory);
  return withEvidenceFiles(dir, (read, group) => publishFiles(dir, env, read, group));
}

function publishFiles(dir, env, read, group) {
  const before = diagnosticSnapshot(dir);
  const validators = verify(dir, env.GITHUB_SHA, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT,
    env.INCLUDE_STABILITY === 'true', group);
  const { ci, accepted, expected, markdown } = checkSummaryFiles(dir, env, validators, verifyCheckout, read, true);
  if (ci === 'PASS') {
    const checked = replayStaged(dir, expected);
    assert.equal(checked.accepted, accepted, 'Staged evidence disagrees with the workflow outcome');
  }
  assert.deepEqual(diagnosticSnapshot(dir), before, 'Staged evidence changed during publication');
  return markdown;
}

export function checkPublication(dir, env, validators, recheck = verifyCheckout) {
  return withEvidenceFiles(dir, read => checkSummaryFiles(dir, env, validators, recheck, read).markdown);
}

function checkSummaryFiles(directory, env, validators, recheck, read, staging = false) {
  assert.equal(env.ARCHIVE_OUTCOME, 'success', 'Evidence upload failed');
  const prefix = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY +
    '/actions/runs/' + env.GITHUB_RUN_ID + '/artifacts/';
  assert.match(env.ARCHIVE_ID, /^[1-9]\d*$/, 'Missing archive ID');
  assert.equal(env.ARCHIVE_URL, prefix + env.ARCHIVE_ID, 'Wrong workflow run or archive link');

  const dir = resolve(directory);
  assert.ok(lstatSync(dirname(dir)).isDirectory() && lstatSync(dir).isDirectory(), 'Expected summary directory');
  assert.ok(['true', 'false'].includes(env.REQUIRE_RELEASE));
  assert.ok(['true', 'false'].includes(env.INCLUDE_STABILITY));
  const mode = env.REQUIRE_RELEASE === 'true' ? 'strict' : env.INCLUDE_STABILITY === 'true' ? 'stability' : 'ci';
  const expected = { head: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    event: env.GITHUB_EVENT_NAME, mode, digest: env.REPORT_SHA256 };
  const result = readReport(read('result.json'), expected);
  if (staging && result.ci === 'PASS') stagedSnapshot(dir, expected.mode !== 'ci');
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
  assert.deepEqual(read('summary.md'), Buffer.from(markdown), 'Summary differs from report');
  // Keep validator order: later consumer jobs compare notices with earlier
  // jobs. A rejection after a successful command must still be reproducible.
  // Failed, skipped and cancelled commands need no output files.
  let steps;
  for (const { id, status, evidence, reason } of result.checks) {
    if (status === 'FAIL' && reason !== undefined) {
      steps ??= workflowSteps(env, env.INCLUDE_STABILITY === 'true');
      const outputs = validatorOutputs(steps, id);
      assert.equal(typeof validators[id], 'function', 'Missing validator: ' + id);
      assert.throws(() => validators[id](outputs), id === 'windows' ? { message: reason } : undefined,
        'Cannot reproduce ' + id + ' rejection');
      continue;
    }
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
  checkWorkflowChecks(result.checks, env, env.INCLUDE_STABILITY === 'true');
  if (result.checks.find(c => c.id === 'inputs').status === 'PASS') recheck(result.head);
  checkUpload(env);
  return { ci: result.ci, accepted, expected, markdown: markdown + '[Download acceptance evidence](' + env.ARCHIVE_URL + ')\n' };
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
