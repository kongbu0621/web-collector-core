import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha } from './evidence.mjs';
import { accepts, renderSummary } from './report.mjs';

// The upload also runs on failure to retain partial diagnostics. Its success
// alone says nothing about whether this attempt finished evaluating the checks.
export function verifiedSummary(dir, env) {
  assert.equal(env.ARCHIVE_OUTCOME, 'success', 'Evidence upload failed');
  const prefix = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY +
    '/actions/runs/' + env.GITHUB_RUN_ID + '/artifacts/';
  assert.match(env.ARCHIVE_ID, /^[1-9]\d*$/, 'Missing archive ID');
  assert.equal(env.ARCHIVE_URL, prefix + env.ARCHIVE_ID, 'Wrong workflow run or archive link');

  const bytes = readFileSync(join(dir, 'result.json'));
  assert.equal(sha(bytes), env.REPORT_SHA256, 'Missing or mismatched report output');
  const result = JSON.parse(bytes);
  assert.equal(result.head, env.GITHUB_SHA);
  assert.equal(result.run, env.GITHUB_RUN_ID);
  assert.equal(result.attempt, env.GITHUB_RUN_ATTEMPT);
  assert.equal(result.event, env.GITHUB_EVENT_NAME);
  assert.ok(['true', 'false'].includes(env.REQUIRE_RELEASE));
  assert.equal(result.requireRelease, env.REQUIRE_RELEASE === 'true');
  assert.equal(env.REPORT_OUTCOME, accepts(result, result.requireRelease) ? 'success' : 'failure',
    'Unexpected report step outcome');
  const markdown = renderSummary(result);
  assert.equal(readFileSync(join(dir, 'summary.md'), 'utf8'), markdown, 'Summary differs from report');
  return markdown + '[Download acceptance evidence](' + env.ARCHIVE_URL + ')\n';
}

if (import.meta.main) {
  const summary = verifiedSummary('artifacts/ci', process.env);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
