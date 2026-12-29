import { installation, changeMinimatch } from './consumer-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readArm64 } from './arm64.mjs';
import { readBrowserEvidence } from './browsers.mjs';
import { sha, withEvidenceFiles } from './evidence.mjs';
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

test('GX10 P1 rejects evidence rewritten or replaced during a read', t => {
  const dir = mkdtempSync(join(tmpdir(), 'arm64-read-'));
  const path = join(dir, 'arm64.json');
  const original = encode({ status: 'PASS' });
  const read = fs.readFileSync;
  t.after(() => {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const change of [
    () => {
      writeFileSync(path, encode({ status: 'FAIL' }));
      fs.utimesSync(path, 1, 1); // Deterministic even on coarse timestamp filesystems.
    },
    () => {
      fs.renameSync(path, path + '.saved');
      writeFileSync(path, original);
    },
  ]) {
    writeFileSync(path, original);
    let descriptor;
    fs.readFileSync = (fd, ...args) => {
      const bytes = read(fd, ...args);
      if (typeof fd === 'number') {
        descriptor = fd;
        change();
      }
      return bytes;
    };
    syncBuiltinESMExports();
    assert.throws(() => readBrowserEvidence(dir, 'arm64.json'), /changed while reading/);
    assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
    fs.readFileSync = read;
    syncBuiltinESMExports();
    assert.deepEqual(readBrowserEvidence(dir, 'arm64.json'), read(path));
  }
});

test('GX10 P1 rechecks earlier files before accepting the complete evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'arm64-group-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['arm64.json', 'cases.ndjson', 'results.tap', 'package.tgz'];
  const data = Buffer.from('original');
  for (const file of files) writeFileSync(join(dir, file), data);
  const verify = change => withEvidenceFiles(dir, read => {
    for (const file of files) assert.deepEqual(read(file), data);
    change?.();
    return 'verified';
  });
  for (const file of files) {
    const path = join(dir, file);
    for (const change of [
      () => { fs.renameSync(path, path + '.old'); writeFileSync(path, data); },
      () => { writeFileSync(path, data); fs.utimesSync(path, 1, 1); },
      () => fs.truncateSync(path),
      () => fs.unlinkSync(path),
    ]) {
      assert.throws(() => verify(change), /evidence changed|ENOENT/);
      writeFileSync(path, data);
      assert.equal(verify(), 'verified');
    }
  }
});

test('GX10 P1 releases every evidence handle on completion or failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'arm64-close-'));
  const files = ['arm64.json', 'cases.ndjson', 'results.tap'];
  for (const file of files) writeFileSync(join(dir, file), file);
  const handles = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => {
    const fd = open(...args);
    handles.push(fd);
    return fd;
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  syncBuiltinESMExports();
  for (const outcome of ['success', 'missing', 'invalid', 'changed']) {
    handles.length = 0;
    const verify = () => withEvidenceFiles(dir, read => {
      for (const file of files) read(file);
      assert.equal(new Set(handles).size, files.length);
      for (const fd of handles) assert.ok(fs.fstatSync(fd).isFile());
      if (outcome === 'missing') read('absent');
      if (outcome === 'invalid') throw new Error('Invalid receipt');
      if (outcome === 'changed') fs.utimesSync(join(dir, files[0]), 1, 1);
    });
    if (outcome === 'success') verify();
    else assert.throws(verify, /ENOENT|Invalid receipt|evidence changed/);
    assert.equal(handles.length, files.length);
    for (const fd of handles) assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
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
    inspectedRuns: 22, checks: [...policy.consumer, ...policy.browserConsumer] };
  const packages = JSON.parse(readFileSync('docs/evidence/v01-npm-notices.json')).packages;
  Object.assign(packages, JSON.parse(readFileSync('docs/evidence/v01-consumer-notices.json')).packages);
  for (const key of [...consumer.consumerDependencies.omitted, ...consumer.consumerDependencies.sourceOnly])
    delete packages[key];
  consumer.consumerNotices = { platform: 'linux-arm64', packages };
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
  assert.throws(check, assert.AssertionError);
  data.browsers.consumer.consumerDependencies = installation('linux-arm64', changeMinimatch);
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
