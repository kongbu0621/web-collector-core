import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkNative, expectedRows } from './native-report.mjs';
import { accepts, evaluate, verify } from './report.mjs';
import { validateBuild } from '../../scripts/install-browsers.mjs';

test('Windows browser builds must be packaged, pinned and platform specific', () => {
  const pkg = JSON.parse(readFileSync('package.json'));
  assert.ok(pkg.files.includes('browser-locks/win32-x64.json'));
  const base = JSON.parse(readFileSync('browsers.lock.json'));
  const windows = JSON.parse(readFileSync('browser-locks/win32-x64.json'));
  assert.equal(windows.platform, 'win32-x64');
  assert.deepEqual(Object.keys(windows.builds).sort(), ['camoufox', 'chromium-full', 'chromium-headless']);
  for (const [name, entry] of Object.entries(windows.builds)) {
    validateBuild(windows, name);
    assert.equal(entry.version, base.builds[name].version);
    assert.match(entry.executable, /\.exe$/);
    assert.match(entry.archive_sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(entry.archive_sha256, base.builds[name].archive_sha256);
    assert.match(entry.url, /^https:\/\/.*win(?:64|\.x86_64)\.zip$/);
  }
  assert.ok(windows.builds['chromium-full'].files['chrome.dll']);
  assert.ok(windows.builds.camoufox.files['xul.dll']);
});

test('Windows results require the native job, successful download and complete validation', () => {
  const steps = Object.fromEntries(evaluate({}, {}).checks.map(c => [c.id, { outcome: 'success' }]));
  const checks = Object.fromEntries(Object.keys(verify('unused')).map(id => [id, () => ({})]));
  const state = () => evaluate(steps, checks).releaseChecks.find(c => c.id.startsWith('Windows')).status;
  assert.equal(state(), 'PASS');
  assert.equal(accepts(evaluate(steps, checks), true), false);
  delete steps.windows;
  assert.equal(state(), 'NOT_RUN');
  assert.equal(accepts(evaluate(steps, checks), false), false);
  steps.windows = { outcome: 'failure' };
  assert.equal(state(), 'FAIL');
  steps.windows = { outcome: 'cancelled' };
  assert.equal(state(), 'BLOCKED');
  steps.windows = { outcome: 'success' };
  checks.windows = () => { throw Error('invalid'); };
  assert.equal(state(), 'FAIL');
});

test('Windows rejects wrong hosts, stale packages and contradictory lifecycle evidence', () => {
  const platform = 'win32-x64';
  const lock = JSON.parse(readFileSync('browser-locks/' + platform + '.json'));
  const probes = {};
  for (const [name, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    const { version, archive_sha256 } = lock.builds[build];
    probes[name] = { build, version, archive: archive_sha256, launch: true, guard: true };
  }
  const inputs = { head: 'a'.repeat(40), run: '17', platform, node: process.version, build: 'b',
    tests: 'c', lock: 'd', packageSha256: 'e', dependencies: 'f', native: {} };
  const counts = { cmd: 18, powershell: 18, sh: 18 };
  const inspected = { initial: counts, reinstalled: { ...counts } };
  const report = { inputs, attempt: '1', probes, rows: expectedRows(probes),
    consumerDependencies: {}, consumerNotices: {},
    cleanup: { remainingProcesses: 0, removed: true, uninstalled: true, inspected },
    host: { os: 'Windows_NT', release: '10.0.26100', machine: 'x86_64', cpu: 'AMD64',
      runner: 'Windows-X64', python: 'Python 3.11.15', npm: '11.0.0', sqlite: '3.52.0' } };
  for (const row of report.rows) if (row.operation === 'timeout') row.duration_ms = row.mode === 'http' ? 1800 : 15000;
  const check = r => checkNative(r, inputs, '1', lock);
  assert.equal(check(report).cases, 18);
  assert.deepEqual(check(report).inspected, inspected);
  for (const phase of ['initial', 'reinstalled']) {
    for (const launcher of Object.keys(counts)) {
      for (const value of [undefined, 0, 17, 19, '18', true]) {
        const copy = structuredClone(report);
        if (value === undefined) delete copy.cleanup.inspected[phase][launcher];
        else copy.cleanup.inspected[phase][launcher] = value;
        assert.throws(() => check(copy));
      }
    }
  }
  for (const name of Object.keys(inputs)) {
    const copy = structuredClone(report);
    copy.inputs[name] += '1';
    assert.throws(() => check(copy));
  }
  for (const change of [
    r => r.attempt = '2', r => r.host.cpu = 'ARM64', r => r.host.machine = 'aarch64',
    r => r.host.os = 'Linux', r => r.host.runner = 'Linux-X64', r => r.host.release = '',
    r => r.probes.camoufox.guard = false, r => r.probes.chromium.launch = false,
    r => r.rows.pop(), r => r.rows.push(r.rows[0]), r => r.rows[0] = r.rows[1],
    r => r.rows[2].types.splice(5, 1), r => r.rows[3].requests.reverse(),
    r => r.rows[4].status = 'success', r => r.rows[5].pages[0][2] = 'CANCELLED',
    r => r.rows[8].attempts[0][0] = 'impit', r => r.rows[13].attempts[0][1] = 'unknown',
    r => delete r.rows[5].duration_ms, r => r.rows[5].duration_ms = 1798,
    r => r.rows[10].duration_ms = 1800, r => r.rows[15].duration_ms = 45000,
    r => r.rows[15].requests = [], r => r.rows[15].attempts[0][1] = null,
    r => delete r.cleanup.uninstalled, r => r.cleanup.remainingProcesses++, r => r.cleanup.removed = false,
    r => delete r.cleanup.inspected, r => r.cleanup.inspected.initial = 18, r => r.cleanup.inspected.reinstalled.extra = 1,
    r => delete r.cleanup.inspected.reinstalled, r => r.cleanup.inspected.reinstalled = '18',
    r => r.cleanup.inspected.extra = true,
    r => r.ids = [], r => r.history = [], r => r.host.history = [], r => delete r.consumerDependencies,
    r => delete r.consumerNotices,
  ]) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => check(copy));
  }
});


test('Windows inventories reject ambiguous paths, duplicate aliases and missing native libraries', () => {
  const lock = JSON.parse(readFileSync('browser-locks/win32-x64.json'));
  for (const [build, dll, count] of [['camoufox', 'xul.dll', 46], ['chromium-full', 'chrome.dll', 22],
    ['chromium-headless', 'libEGL.dll', 10]]) {
    assert.equal(Object.keys(lock.builds[build].files).length, count);
    for (const bad of ['c:alias', 'dir/name:stream', 'COM1.txt', 'AUX', 'dot.', 'space ', dll.toUpperCase()]) {
      const copy = structuredClone(lock);
      copy.builds[build].files[bad] = '0'.repeat(64);
      assert.throws(() => validateBuild(copy, build), bad);
    }
    const copy = structuredClone(lock);
    delete copy.builds[build].files[dll];
    assert.throws(() => validateBuild(copy, build));
  }
});

test('GX10 P1 archives and executables are distinct from both release platforms', () => {
  const lock = JSON.parse(readFileSync('browser-locks/linux-arm64.json'));
  const reference = JSON.parse(readFileSync('browsers.lock.json'));
  const windows = JSON.parse(readFileSync('browser-locks/win32-x64.json'));
  assert.equal(lock.platform, 'linux-arm64');
  // The smoke validator may only accept an ARM64 workload on the actual
  // native host. Its output can never satisfy the Linux x64 A28 verifier.
  const sample = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', 'tests/diagnostics/network-audit.py', 'normal', JSON.stringify({ start: { arch: 'arm64' } })],
    { encoding: 'utf8' })).report;
  assert.equal(sample.status, process.platform === 'linux' && process.arch === 'arm64' ? 'PASS_SAMPLE' : 'NOT_PASSED');
  assert.ok(JSON.parse(readFileSync('package.json')).files.includes('browser-locks/linux-arm64.json'));
  const files = { 'chromium-full': 'chrome', 'chromium-headless': 'headless_shell', camoufox: 'camoufox-bin' };
  assert.deepEqual(Object.keys(lock.builds).sort(), Object.keys(files).sort());
  const hashes = new Set();
  for (const [name, executable] of Object.entries(files)) {
    const build = lock.builds[name];
    validateBuild(lock, name);
    assert.equal(build.executable, executable);
    assert.match(build.url, /^https:\/\/.*arm64\.zip$/);
    assert.match(build.archive_sha256, /^[a-f0-9]{64}$/);
    hashes.add(build.archive_sha256);
    for (const other of [windows, reference]) {
      assert.equal(build.version, other.builds[name].version);
      assert.notEqual(build.archive_sha256, other.builds[name].archive_sha256);
    }
  }
  assert.equal(hashes.size, 3);
  assert.match(lock.builds.camoufox.files['libxul.so'], /^[a-f0-9]{64}$/);
});

test('Windows Camoufox revalidates only unchanged private helper bytes after launch', async t => {
  // Simulate only the NTFS timestamp observation. Reads, identity and the
  // locked bytes are real. The actual change is exercised on windows-2025.
  const { browserFiles } = await import('../../dist/backends/browser-files.js');
  const fs = (await import('node:fs')).default;
  const fsp = (await import('node:fs/promises')).default;
  const { createHash } = await import('node:crypto');
  const { syncBuiltinESMExports } = await import('node:module');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = fs.mkdtempSync(join(tmpdir(), 'browser-check-'));
  const manifest = join(directory, 'manifest.json');
  const helper = 'private_browsing.exe', files = {};
  for (const name of ['camoufox.exe', 'xul.dll', 'mozglue.dll', helper]) {
    files[name] = createHash('sha256').update(name).digest('hex');
    fs.writeFileSync(join(directory, name), name, { mode: 0o700 });
  }
  fs.writeFileSync(manifest, JSON.stringify({ schema_version: '1', camoufox: { build: 'camoufox', directory } }));
  const lock = JSON.stringify({ schema_version: '1', platform: 'win32-x64',
    builds: { camoufox: { version: '1', executable: 'camoufox.exe', files } } });
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  const arch = Object.getOwnPropertyDescriptor(process, 'arch');
  const { lstat } = fsp, { readSync, lstatSync } = fs;
  t.after(() => {
    Object.defineProperty(process, 'platform', previous);
    Object.defineProperty(process, 'arch', arch);
    Object.assign(fs, { readSync, lstatSync });
    fsp.lstat = lstat;
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
  let changed = helper, field = 'ctimeNs';
  function earlier(info) {
    info.ctimeNs -= 1n;
    if (field !== 'ctimeNs') info[field] -= 1n;
  }
  fsp.lstat = async (path, ...args) => {
    const info = await lstat(path, ...args);
    if (path === join(directory, changed)) earlier(info);
    return info;
  };
  syncBuiltinESMExports();
  // Change timestamps only after the first full inventory has been checked.
  let phase = 'initial';
  fs.lstatSync = (path, ...args) => {
    const info = lstatSync(path, ...args);
    if (phase === 'initial' && path === join(directory, changed)) earlier(info);
    return info;
  };
  syncBuiltinESMExports();
  async function revision() {
    phase = 'initial';
    const files = await browserFiles(manifest, 'camoufox', lock);
    phase = 'launched';
    return files;
  }
  let inventory = await revision();
  assert.throws(() => inventory.recheck());
  inventory.recheck('after-launch');
  inventory.recheck();
  changed = 'xul.dll';
  inventory = await revision();
  assert.throws(() => inventory.recheck('after-launch'));
  changed = helper;
  for (field of ['ino', 'size', 'mtimeNs', 'mode', 'birthtimeNs', 'nlink', 'uid', 'gid']) {
    inventory = await revision();
    assert.throws(() => inventory.recheck('after-launch'), field);
  }
  field = 'ctimeNs';
  for (const issue of ['corrupt', 'short', 'replace']) {
    inventory = await revision();
    let called = false;
    fs.readSync = (fd, bytes, ...args) => {
      called = true;
      if (issue === 'short') return 0;
      const count = readSync(fd, bytes, ...args);
      if (issue === 'corrupt') bytes[0] ^= 1;
      if (issue === 'replace') {
        const file = join(directory, helper);
        fs.renameSync(file, file + '.old');
        fs.writeFileSync(file, helper);
      }
      return count;
    };
    syncBuiltinESMExports();
    assert.throws(() => inventory.recheck('after-launch'), issue);
    assert.ok(called);
    fs.readSync = readSync;
    syncBuiltinESMExports();
  }
});
