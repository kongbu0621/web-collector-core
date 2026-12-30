// The report and summary run on opposite sides of the archive upload.
// Retain the original outcomes before download and producer states are folded
// into CI checks. Only a digest crosses steps, never the raw Actions context.
import assert from 'node:assert/strict';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { sha } from './evidence.mjs';

const digest = /^[a-f0-9]{64}$/;
const outcomes = new Set(['success', 'failure', 'cancelled', 'skipped']);

export function readSteps(env) {
  const steps = decodeJson(Buffer.from(env.STEP_RESULTS), 'workflow steps', false);
  assert.ok(steps && typeof steps === 'object' && !Array.isArray(steps));
  return steps;
}

function checkStep(step, name) {
  assert.ok(outcomes.has(step?.outcome), 'Unknown workflow outcome: ' + name);
  // None of the acceptance steps uses continue-on-error.
  assert.equal(step.conclusion, step.outcome, 'Inconsistent workflow conclusion: ' + name);
  assert.ok(step.outputs && typeof step.outputs === 'object' && !Array.isArray(step.outputs), name);
}

function context(env, steps, report) {
  assert.match(report, digest);
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo } = env;
  assert.match(server, /^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/);
  assert.equal(new URL(server).origin, server);
  assert.match(repo, /^[\w.-]+\/[\w.-]+$/);
  assert.ok(repo.split('/').every(part => part !== '.' && part !== '..'));
  assert.equal(steps.checkout?.outcome, 'success', 'Missing successful workflow checkout');
  assert.equal(steps.checkout.outputs.commit, env.GITHUB_SHA, 'Workflow checkout differs from the report');
  assert.ok(['true', 'false'].includes(env.INCLUDE_STABILITY));
  if (env.REQUIRE_RELEASE === 'true') assert.equal(env.INCLUDE_STABILITY, 'true');

  // JSON object ordering and runner-local paths are not evidence.
  const inputs = Object.keys(steps).sort().map(name => {
    const step = steps[name];
    checkStep(step, name);
    const pin = step.outputs.sha256;
    if (pin !== undefined) assert.equal(typeof pin, 'string');
    return [name, step.outcome, pin ?? ''];
  });
  const keys = ['CORE_OUTCOME', 'BROWSER_OUTCOME', 'REGRESSION_OUTCOME', 'BROWSER_SHA256',
    'NETWORK_OUTCOME', 'NETWORK_SHA256', 'WINDOWS_OUTCOME', 'WINDOWS_SHA256'];
  if (env.INCLUDE_STABILITY === 'true') keys.push('STABILITY_OUTCOME', 'STABILITY_SHA256');
  const producers = keys.map(key => [key, env[key] ?? '']);
  // All rejected A07 inputs share one public marker. Include the original
  // dispatch value only in this digest to detect a change after evaluation.
  return sha(JSON.stringify([server, repo, env.GITHUB_SHA, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT,
    env.GITHUB_EVENT_NAME, env.REQUIRE_RELEASE, env.INCLUDE_STABILITY, env.A07_RECEIPT ?? '', inputs, producers, report]));
}

export function reportContext(env, report) {
  const steps = readSteps(env);
  assert.ok(!Object.hasOwn(steps, 'report') && !Object.hasOwn(steps, 'archive'), 'Unexpected future step');
  return context(env, steps, report);
}

export function checkUpload(env) {
  const { report, archive, ...steps } = readSteps(env);
  checkStep(report, 'report');
  checkStep(archive, 'archive');
  assert.equal(report.outcome, env.REPORT_OUTCOME);
  assert.equal(report.outputs.sha256, env.REPORT_SHA256);
  assert.equal(report.outputs.context, context(env, steps, env.REPORT_SHA256), 'Workflow inputs changed after evaluation');
  assert.equal(archive.outcome, 'success');
  assert.equal(archive.outputs['artifact-id'], env.ARCHIVE_ID);
  assert.equal(archive.outputs['artifact-url'], env.ARCHIVE_URL);
  assert.match(env.ARCHIVE_DIGEST, digest);
  assert.equal(archive.outputs['artifact-digest'], env.ARCHIVE_DIGEST);
}
