import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { sha, withEvidenceFiles } from './evidence.mjs';
import { checkedOutcome, renderSummary } from './report.mjs';
import { practiceCheck, receiptFrom } from './a07.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import policy from './pr21.json' with { type: 'json' };

// The upload also runs on failure to retain partial diagnostics. Its success
// alone says nothing about whether this attempt finished evaluating the checks.
export function verifiedSummary(dir, env) {
  return withEvidenceFiles(dir, read => checkSummary(read, env));
}

function checkSummary(read, env) {
  assert.equal(env.ARCHIVE_OUTCOME, 'success', 'Evidence upload failed');
  const prefix = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY +
    '/actions/runs/' + env.GITHUB_RUN_ID + '/artifacts/';
  assert.match(env.ARCHIVE_ID, /^[1-9]\d*$/, 'Missing archive ID');
  assert.equal(env.ARCHIVE_URL, prefix + env.ARCHIVE_ID, 'Wrong workflow run or archive link');

  const bytes = read('result.json');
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
  const markdown = renderSummary(result);
  assert.deepEqual(read('summary.md'), Buffer.from(markdown), 'Summary differs from report');
  return markdown + '[Download acceptance evidence](' + env.ARCHIVE_URL + ')\n';
}

if (import.meta.main) {
  const summary = verifiedSummary('artifacts/ci', process.env);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
