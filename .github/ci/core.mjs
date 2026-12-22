import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const shards = 8;

export function coreFiles() {
  return readdirSync('tests', { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => 'tests/' + entry.name).sort();
}

export function partition(files, index) {
  assert.ok(Number.isInteger(index) && index >= 1 && index <= shards);
  return files.filter((_, i) => i % shards === index - 1);
}

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function buildFiles() {
  const files = readdirSync('dist', { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(e => join(e.parentPath, e.name).split(sep).join('/')).sort();
  assert.ok(files.includes('dist/index.js') && files.includes('dist/index.d.ts'));
  return files;
}

export function buildDigest() {
  return sha(JSON.stringify(buildFiles().map(file => [file, sha(readFileSync(file))])));
}

export function runFiles(files, dir) {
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
  return { tap: sha(readFileSync(tap)), cases: sha(readFileSync(cases)) };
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
    attempt: process.env.GITHUB_RUN_ATTEMPT, build: buildDigest(),
  };
  // Preserve the assignment on failure. Only a completed run gets output hashes.
  const save = value => writeFileSync(join(dir, 'files.json'), JSON.stringify(value, null, 2) + '\n');
  save(manifest);
  const hashes = runFiles(files, dir);
  assert.equal(buildDigest(), manifest.build, 'Compiled files changed during tests');
  save({ ...manifest, hashes });
}
