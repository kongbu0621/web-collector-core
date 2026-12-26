// Opt-in, local only. Never run live site access in a public workflow.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { buildDigest } from '../.github/ci/core.mjs';
import { verifyCheckout } from '../.github/ci/checkout.mjs';
import { collect, versions } from '../dist/index.js';
import { decodeJson } from './install-browsers.mjs';
import { evaluateSamples, replaySample, stop } from './practice-evidence.mjs';
import { permission } from './practice-permission.mjs';
import { configuration, digest, origin, plan } from './practice-source.mjs';

const { values } = parseArgs({ options: {
  'browser-manifest': { type: 'string' }, 'data-dir': { type: 'string' },
  report: { type: 'string' }, 'check-sha256': { type: 'string' },
} });
const { 'data-dir': data_dir, 'browser-manifest': browser_manifest, report, 'check-sha256': expected } = values;
const git = name => execFileSync('git', ['rev-parse', name], { encoding: 'utf8' }).trim();
const iso = text => {
  assert.equal(new Date(text).toISOString(), text);
  return Date.parse(text);
};
const receipt = bytes => decodeJson(bytes, 'private practice report', false);

async function main() {
  assert.ok([data_dir, browser_manifest, report].every(path => path && isAbsolute(path)));
  const head = git('HEAD');
  verifyCheckout(head);
  const platform = process.platform + '-' + process.arch;
  assert.ok(['linux-arm64', 'linux-x64', 'win32-x64'].includes(platform));
  const http = readFileSync('browsers.lock.json', 'utf8');
  const browser = platform === 'linux-x64' ? http : readFileSync('browser-locks/' + platform + '.json', 'utf8');
  assert.equal(JSON.parse(browser).platform, platform);
  const runtime = { http, browser, versions: versions() };
  function inputs() {
    return { head, tree: git('HEAD^{tree}'), build: buildDigest(), platform, versions: versions(),
      dependencies: digest(readFileSync('package-lock.json')), manifest: digest(readFileSync(browser_manifest)),
      browser: digest(browser), http: digest(http) };
  }
  const before = inputs();
  let document, sha256;
  if (expected !== undefined) {
    const bytes = readFileSync(report);
    sha256 = digest(bytes);
    assert.equal(sha256, expected);
    document = receipt(bytes);
    assert.deepEqual(document.inputs, before);
  } else {
    assert.ok(!process.env.CI && !process.env.GITHUB_ACTIONS && !existsSync(report));
    assert.ok(!process.env.NODE_TLS_REJECT_UNAUTHORIZED && !process.env.NODE_USE_ENV_PROXY);
    assert.ok(!Object.keys(process.env).some(name => /^(?:https?|all)_proxy$/i.test(name)));
    if (!existsSync(data_dir)) mkdirSync(data_dir, { mode: 0o700 });
    const info = lstatSync(data_dir);
    assert.ok(info.isDirectory() && readdirSync(data_dir).length === 0);
    if (process.platform !== 'win32') assert.ok(info.uid === process.getuid() && (info.mode & 0o077) === 0);
  }
  const policy = expected === undefined ? await permission() : document.permission;
  assert.equal(policy.origin, origin);
  assert.ok(Number.isInteger(policy.interval) && policy.interval >= 2200 && policy.interval <= 10000);
  for (const key of ['robots', 'home']) assert.match(policy[key], /^[a-f0-9]{64}$/);
  assert.ok(iso(policy.checked) >= iso(policy.started) + policy.interval);
  const samples = [];
  for (const spec of plan) {
    let id;
    if (expected !== undefined) {
      id = document.samples[samples.length].run_id;
    } else {
      await sleep(policy.interval + 100);
      const { source, request } = configuration(spec, policy.interval);
      for await (const event of collect(request, { source, data_dir, browser_manifest })) id ??= event.run_id;
    }
    const row = await replaySample(data_dir, id, spec, policy.interval, runtime);
    assert.ok(iso(row.started_at) >= iso(samples.at(-1)?.finished_at ?? policy.checked) + policy.interval);
    assert.ok(iso(row.finished_at) - iso(policy.started) <= 30 * 60 * 1000);
    samples.push(row);
    console.error(row.kind, row.mode, row.repeat, row.valid_content ? 'CONTENT' : row.code ?? 'INVALID', row.http);
    if (stop(row)) break;
  }
  assert.deepEqual(readdirSync(join(data_dir, 'runs')).sort(), samples.map(s => s.run_id).sort());
  verifyCheckout(head);
  assert.deepEqual(inputs(), before);
  const result = { inputs: before, permission: policy, samples, ...evaluateSamples(samples) };
  if (expected !== undefined) assert.deepEqual(document, result);
  else {
    const bytes = JSON.stringify(result, null, 2) + '\n';
    writeFileSync(report, bytes, { flag: 'wx', mode: 0o600 });
    sha256 = digest(bytes);
  }
  console.log(JSON.stringify({ sha256, head, a07: result.a07, acceptance: result.acceptance, aggregate: result.aggregate }));
  return result.acceptance === 'PASS' ? 0 : 1;
}

// Do not dump assertion operands, local paths, environment or untrusted content.
process.exitCode = 2;
main().then(code => { process.exitCode = code; }, () => {
  console.error('Invalid practice setup, permission, trial or evidence. No pass. Keep the local journals for review.');
});
