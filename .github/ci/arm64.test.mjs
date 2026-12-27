import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readArm64 } from './arm64.mjs';
import { readBrowserEvidence } from './browsers.mjs';
import { sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };
import { consumerReport } from '../../scripts/dependency-inventory.mjs';
import { checkResolution } from './report.mjs';

const lock = readFileSync('package-lock.json');
const tools = { tree: 'a'.repeat(40), python: 'Python 3.12.3', npm: '11.21.3' };
const encode = data => Buffer.from(JSON.stringify(data));

test('GX10 P1 reads regular evidence without following links or waiting for pipes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'arm64-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = encode({ result: 'sample' });
  writeFileSync(join(dir, 'arm64.json'), bytes);
  assert.deepEqual(readBrowserEvidence(dir, 'arm64.json'), bytes);
  assert.throws(() => readBrowserEvidence(dir, '.'), /regular evidence file/);
  if (process.platform === 'linux') {
    symlinkSync('arm64.json', join(dir, 'results.tap'));
    execFileSync('mkfifo', [join(dir, 'cases.ndjson')]);
    assert.throws(() => readBrowserEvidence(dir, 'results.tap'), /regular evidence file/);
    // Bound this regression even if a future reader opens the FIFO before checking.
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { readBrowserEvidence } from './.github/ci/browsers.mjs';
      assert.throws(() => readBrowserEvidence(process.argv[1], 'cases.ndjson'), /regular evidence file/);
    `, dir], { timeout: 10000 });
  }
});

// Use valid, internally consistent consumer inventories for all three hosts.
// Their package and version checks alone cannot identify the installed CPU.
function inventory(os, cpu) {
  const source = JSON.parse(lock);
  const { sourceOnly, differences } = JSON.parse(readFileSync('docs/evidence/v01-consumer-notices.json'));
  const rows = new Map(Object.entries(source.packages));
  rows.delete('');
  for (const path of sourceOnly) rows.delete(path);
  for (const pin of differences) rows.set(pin.path, pin);
  const result = consumerReport(Array.from(rows, ([path, pin]) => ({
    path, version: pin.version, license: pin.license, integrity: pin.integrity,
    installed: (!pin.os || pin.os.includes(os)) && (!pin.cpu || pin.cpu.includes(cpu)) &&
      (!pin.libc || pin.libc.includes('glibc')),
  })), source);
  assert.equal(checkResolution(result), 12);
  return result;
}

function receipt() {
  const environment = { ...tools, machine: 'aarch64', os: 'Linux 6.17.0-1031-nvidia', lock: sha(lock),
    utc: '2026-12-01T00:00:00.000Z' };
  const consumer = { status: 'PASS', package: 'test.tgz', sha256: sha('package'), browserProbes: {},
    consumerDependencies: inventory('linux', 'arm64'), files: 123, buildFiles: 100, assets: 10,
    checks: [...policy.consumer, ...policy.browserConsumer] };
  return { environment, browsers: { inputs: {}, attempt: '1', probes: {}, hashes: {}, consumer }, pack: [] };
}

test('GX10 P1 rejects other native consumer trees and unreviewed resolutions', () => {
  const data = receipt();
  const check = () => readArm64(encode(data), tools);
  assert.deepEqual(check(), data);
  for (const os of ['linux', 'win32']) {
    data.browsers.consumer.consumerDependencies = inventory(os, 'x64');
    assert.throws(check, /optional platform packages/);
  }
  data.browsers.consumer.consumerDependencies = inventory('linux', 'arm64');
  data.browsers.consumer.consumerDependencies.differences[0].version += '-unreviewed';
  assert.throws(check, /ARM64 consumer resolution/);
});

test('GX10 P1 binds the toolchain and rejects contradictory or ambiguous receipts', () => {
  const data = receipt();
  for (const change of [
    r => r.status = 'FAIL', r => r.browsers.status = 'FAIL', r => r.browsers.attempt = '2',
    r => r.browsers.consumer.platform = 'linux-x64', r => r.browsers.consumer.status = 'FAIL',
    r => r.browsers.consumer.checks.push('unknown'), r => r.browsers.consumer.checks.pop(),
    r => r.environment.machine = 'x86_64', r => r.environment.platform = 'linux-x64',
    r => r.environment.python = 'Python 3.11.1', r => r.environment.npm = '11.21.2',
    r => r.environment.tree = 'b'.repeat(40), r => r.environment.utc += 'Z', r => r.environment.lock = sha('other'),
  ]) {
    const copy = structuredClone(data);
    change(copy);
    assert.throws(() => readArm64(encode(copy), tools));
  }
  const text = JSON.stringify(data);
  for (const value of ['123.0', '123e0', '-0', '9007199254740992', '123,"files":123'])
    assert.throws(() => readArm64(Buffer.from(text.replace('"files":123', '"files":' + value)), tools));
});
