import assert from 'node:assert/strict';
import { appendFileSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { diagnosticSnapshot } from './archive.mjs';
import { verifyCheckout } from './checkout.mjs';
import { checkedOutcome, renderSummary, verify } from './report.mjs';
import { readReport, replayStaged } from './replay.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';

// The upload also runs on failure to retain partial diagnostics. Its success
// alone says nothing about whether this attempt finished evaluating the checks.
export function checkSummaryFiles(directory, env) {
  assert.equal(env.ARCHIVE_OUTCOME, 'success', 'Evidence upload failed');
  const prefix = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY +
    '/actions/runs/' + env.GITHUB_RUN_ID + '/artifacts/';
  assert.match(env.ARCHIVE_ID, /^[1-9]\d*$/, 'Missing archive ID');
  assert.equal(env.ARCHIVE_URL, prefix + env.ARCHIVE_ID, 'Wrong workflow run or archive link');

  const dir = resolve(directory);
  assert.ok(lstatSync(dirname(dir)).isDirectory() && lstatSync(dir).isDirectory(), 'Expected summary directory');
  const read = name => {
    const path = join(dir, name);
    assert.ok(lstatSync(path).isFile(), 'Expected regular summary file: ' + name);
    return readFileSync(path);
  };
  assert.ok(['true', 'false'].includes(env.REQUIRE_RELEASE));
  assert.ok(['true', 'false'].includes(env.INCLUDE_STABILITY));
  const mode = env.REQUIRE_RELEASE === 'true' ? 'strict' : env.INCLUDE_STABILITY === 'true' ? 'stability' : 'ci';
  const expected = { head: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    event: env.GITHUB_EVENT_NAME, mode, digest: env.REPORT_SHA256 };
  const result = readReport(read('result.json'), expected);
  const source = practiceCheck(result.checks, env.A07_RECEIPT ?? '');
  assert.ok(receiptFrom(result) === (source.receipt ?? ''), 'A07 workflow input differs from the report');
  const accepted = checkedOutcome(result, result.requireRelease, env.INCLUDE_STABILITY === 'true');
  assert.equal(env.REPORT_OUTCOME, accepted ? 'success' : 'failure',
    'Unexpected report step outcome');
  const markdown = renderSummary(result);
  assert.deepEqual(read('summary.md'), Buffer.from(markdown), 'Summary differs from report');
  return { ci: result.ci, checks: result.checks, accepted, expected,
    markdown: markdown + '[Download acceptance evidence](' + env.ARCHIVE_URL + ')\n' };
}

export function verifiedSummary(directory, env) {
  const dir = resolve(directory);
  const before = diagnosticSnapshot(dir);
  const { ci, checks, accepted, expected, markdown } = checkSummaryFiles(dir, env);
  if (ci === 'PASS') {
    const checked = replayStaged(dir, expected);
    assert.equal(checked.accepted, accepted, 'Staged evidence disagrees with the workflow outcome');
  } else {
    // checkedOutcome requires evidence exactly for successful file-backed
    // checks. Failed steps need not have produced any of their own files.
    const { head, run, attempt, mode } = expected;
    const validators = verify(dir, head, run, attempt, mode !== 'ci');
    for (const { id, evidence } of checks) {
      if (!evidence) continue;
      try {
        assert.deepEqual(validators[id]({ sha256: evidence.reportSha256 }), evidence);
      } catch {
        throw new Error('Cannot reproduce ' + id + ' evidence for the summary');
      }
    }
    if (checks.some(c => c.id === 'inputs' && c.status === 'PASS')) verifyCheckout(head);
  }
  assert.deepEqual(diagnosticSnapshot(dir), before, 'Staged evidence changed during publication');
  return markdown;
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
