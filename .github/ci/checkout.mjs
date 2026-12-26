import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// The commit ID alone cannot detect an edited test, a staged fix or a new
// helper written by the build. Keep generated dist, caches and reports out.
export function verifyCheckout(expected, cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
  const head = git('rev-parse', 'HEAD');
  assert.equal(head, expected, 'Checkout changed from the requested commit');
  const changes = git('status', '--porcelain=v1', '--untracked-files=all', '--',
    'src', 'tests', 'schemas', 'browser-locks', 'scripts', 'examples', 'docs', '.github', '.nvmrc',
    'package.json', 'package-lock.json', 'browsers.lock.json', 'tsconfig.json', 'README.md', 'LICENSE');
  assert.equal(changes, '', 'Uncommitted build or test inputs');
  // An ignored file in these two trees can still be compiled or executed.
  assert.equal(git('ls-files', '--others', '--', 'src', 'tests'), '', 'Untracked source or test input');
}

if (import.meta.main) verifyCheckout(process.env.GITHUB_SHA);
