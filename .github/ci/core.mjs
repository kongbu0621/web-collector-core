import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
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

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = Number(process.argv[2]);
  const files = partition(coreFiles(), index);
  assert.ok(files.length, 'Empty test partition');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(head, process.env.GITHUB_SHA);
  const args = ['--test', '--test-concurrency=1', '--test-reporter=tap', ...files];
  writeFileSync('artifacts/core/files.json', JSON.stringify({
    head, index, files, node: process.version, run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
  }, null, 2) + '\n');
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
