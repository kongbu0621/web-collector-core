// Run a Node producer once. Keep diagnostic output on failure, but publish
// a step output only after success, using the same bytes that we archived.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha } from './core.mjs';

const [name, ...args] = process.argv.slice(2);
assert.match(name, /^[a-z-]+\.(?:json|tap|txt)$/);
assert.ok(args.length);
const child = spawnSync(process.execPath, args, {
  stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024,
});
if (child.error) throw child.error;
writeFileSync(join('artifacts/ci', name), child.stdout);
if (!name.endsWith('.json')) process.stdout.write(child.stdout);
assert.equal(child.status, 0, name + ' producer failed or was interrupted');
assert.ok(child.stdout.length, 'Empty ' + name);
appendFileSync(process.env.GITHUB_OUTPUT, 'sha256=' + sha(child.stdout) + '\n');
