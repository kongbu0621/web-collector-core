import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { verifyCheckout } from './checkout.mjs';
import { coreFiles, sha, testsDigest } from './core.mjs';
import policy from './pr21.json' with { type: 'json' };

const { baseline } = policy;
const git = (...args) => execFileSync('git', ['-c', 'core.quotePath=true', ...args], { encoding: 'utf8' }).replace(/\n$/, '');

// Reconstruct the committed inputs independently of the archived baseline.json.
export function baselineInputs() {
  const head = git('rev-parse', 'HEAD');
  git('merge-base', '--is-ancestor', baseline, head);
  const files = git('ls-tree', '-r', '--name-only', baseline, '--', 'tests', 'schemas').split('\n');
  const tests = files.filter(f => /^tests\/[^/]+\.test\.mjs$/.test(f));
  const contracts = files.filter(f => /^schemas\/[^/]+\.schema\.json$/.test(f));
  assert.equal(tests.length, policy.testFiles);
  assert.equal(contracts.length, policy.schemas);
  const current = coreFiles();
  assert.deepEqual(tests.filter(f => !current.includes(f)), [], 'Missing PR 21 test files');
  assert.deepEqual(readdirSync('schemas').map(f => 'schemas/' + f).sort(), contracts.sort());
  return {
    baseline, head, tree: git('rev-parse', 'HEAD^{tree}'),
    version: JSON.parse(readFileSync('package.json', 'utf8')).version,
    node: process.version, testFiles: current.length, testsSha256: testsDigest(),
    changedTests: git('diff', '--name-status', '--no-renames', '--no-color', '--no-ext-diff', '-O/dev/null',
      baseline, head, '--', 'tests').split('\n').filter(Boolean),
    sha256: Object.fromEntries(['package.json', 'package-lock.json', 'browsers.lock.json', ...contracts]
      .map(file => [file, sha(readFileSync(file))]))
  };
}

if (import.meta.main) {
  verifyCheckout(process.env.GITHUB_SHA ?? git('rev-parse', 'HEAD'));
  const npm = process.env.npm_execpath
    ? execFileSync(process.execPath, [process.env.npm_execpath, '--version'])
    : execFileSync('npm', ['--version']);
  console.log(JSON.stringify({
    ...baselineInputs(), checkedAt: new Date().toISOString(), npm: npm.toString().trim(),
    python: execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['--version']).toString().trim(),
    platform: process.platform, arch: process.arch
  }, null, 2));
}
