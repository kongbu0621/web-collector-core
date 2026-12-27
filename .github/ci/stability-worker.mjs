// Runs under a dedicated Linux subreaper for the entire native workload.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exercise } from './native-cases.mjs';
import { parallel } from './stability-parallel.mjs';

const [scratch, raw] = process.argv.slice(2);
const manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(scratch && raw && manifest && process.env.TMPDIR === join(scratch, 'tmp'));
const python = '/usr/bin/python3';
const write = (name, data) => writeFileSync(join(raw, name), JSON.stringify(data) + '\n', { flag: 'wx' });
write('parallel.json', await parallel(scratch));
write('lifecycle.json', await exercise(process.cwd(), scratch, manifest, python));
assert.deepEqual(readdirSync(process.env.TMPDIR), []);
const fd = openSync(join(raw, 'observer.ndjson'), 'wx');
try {
  execFileSync(python, ['-B', 'scripts/observe-stability.py'], {
    stdio: ['ignore', fd, 'inherit'],
    env: { ...process.env, PYTHONUNBUFFERED: '1', COLLECTOR_STABILITY_EVIDENCE: raw },
  });
} finally { closeSync(fd); }
