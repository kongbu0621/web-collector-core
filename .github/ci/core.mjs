import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyCheckout } from './checkout.mjs';
import { checkFiles, decodeText, partition, sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };
export { partition, sha, shards } from './evidence.mjs';

export function coreFiles() {
  return readdirSync('tests', { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => 'tests/' + entry.name).sort();
}

function treeFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(e => !e.isDirectory()).map(e => {
      assert.ok(e.isFile(), 'Expected a regular file: ' + join(e.parentPath, e.name));
      return join(e.parentPath, e.name).split(sep).join('/');
    }).sort();
}

export function buildFiles() {
  const files = treeFiles('dist');
  assert.ok(files.includes('dist/index.js') && files.includes('dist/index.d.ts'));
  return files;
}

function digest(files) {
  return sha(JSON.stringify(files.map(file => [file, sha(readFileSync(file))])));
}

export const buildDigest = () => digest(buildFiles());
export const testsDigest = () => digest(treeFiles('tests'));

export function runFiles(files, dir, requiredTests = {}) {
  const tap = join(dir, 'results.tap');
  const cases = join(dir, 'cases.ndjson');
  const fd = openSync(tap, 'w');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The runner itself is also exercised by the CI tests.
  try {
    const result = spawnSync(process.execPath, [
      '--test', '--test-concurrency=1', '--test-reporter=tap', '--test-reporter-destination=stdout',
      '--test-reporter=' + new URL('./cases.mjs', import.meta.url).href,
      '--test-reporter-destination=' + cases, ...files,
    ], { env, stdio: ['ignore', fd, 'inherit'] });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Test process failed or was interrupted');
  } finally {
    closeSync(fd);
  }
  // The Node process can exit zero for skipped, TODO and empty files.
  // Fail this matrix job too, so retrying failed jobs reruns the bad group.
  const log = decodeText(readFileSync(tap));
  const summaries = decodeText(readFileSync(cases));
  const expected = files.map(file => relative(process.cwd(), file).split(sep).join('/'));
  checkFiles(expected, summaries, log, requiredTests);
  return { tap: sha(log), cases: sha(summaries) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = Number(process.argv[2]);
  const files = partition(coreFiles(), index);
  assert.ok(files.length, 'Empty test partition');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(head, process.env.GITHUB_SHA);
  const dir = 'artifacts/core';
  const manifest = {
    head, index, files, node: process.version, run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT, build: buildDigest(), testsSha256: testsDigest(),
  };
  // Preserve the assignment on failure. Only a completed run gets output hashes.
  const save = value => writeFileSync(join(dir, 'files.json'), JSON.stringify(value, null, 2) + '\n');
  save(manifest);
  verifyCheckout(head);
  const hashes = runFiles(files, dir, policy.coreRegressions);
  verifyCheckout(head);
  assert.equal(testsDigest(), manifest.testsSha256, 'Test inputs changed during tests');
  assert.equal(buildDigest(), manifest.build, 'Compiled files changed during tests');
  save({ ...manifest, hashes });
}
