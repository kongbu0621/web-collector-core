import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { machine, release, type } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { consumerReport, json, verifyTree } from '../../scripts/dependency-inventory.mjs';
import { buildDigest } from './core.mjs';
import { probeEvidence } from '../../scripts/browser-acceptance.mjs';
import { verifyCheckout } from './checkout.mjs';
import { installedDigest, nativeInputs, checkNative } from './native-report.mjs';

const { GITHUB_SHA: head, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, RUNNER_TEMP,
  RUNNER_OS, RUNNER_ARCH, PROCESSOR_ARCHITECTURE, npm_execpath } = process.env;
const platform = process.platform + '-' + process.arch;
assert.equal(platform, 'win32-x64');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
verifyCheckout(head);
const pkg = JSON.parse(readFileSync('package.json'));
const archive = resolve('artifacts/package', pkg.name + '-' + pkg.version + '.tgz');
const bytes = readFileSync(archive);
const root = mkdtempSync(join(RUNNER_TEMP, 'native 采集-'));
const command = (program, args, inherit = false, env = process.env) => execFileSync(program, args, {
  env,
  cwd: root, encoding: 'utf8', stdio: ['ignore', inherit ? 2 : 'pipe', 'inherit'],
  timeout: 300000, killSignal: 'SIGKILL', windowsHide: true,
})?.trim();
const node = (args, inherit) => command(process.execPath, args, inherit);
const npm = (...args) => node([npm_execpath, ...args], args[0] !== '--version');
let report;
try {
  const env = { os: type(), release: release(), machine: machine(), runner: RUNNER_OS + '-' + RUNNER_ARCH,
    cpu: PROCESSOR_ARCHITECTURE, python: command('python', ['--version']), npm: npm('--version') };
  console.error(JSON.stringify(env));
  // The consumer includes a space and a non-ASCII path. Restrict inherited
  // access before creating any fixture session or download in this directory.
  command('pwsh', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $acl = Get-Acl -LiteralPath .
    $acl.SetAccessRuleProtection($true, $false)
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $me, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath . -AclObject $acl
    if (!(Get-Acl -LiteralPath .).AreAccessRulesProtected) { throw 'Unprotected directory' }
  `]);
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  npm('install', '--ignore-scripts', '--no-audit', '--no-fund', archive);
  npm('rebuild', 'better-sqlite3', '--no-audit', '--no-fund');
  const installation = verifyTree(root, json(join(root, 'package-lock.json')), pkg, bytes);
  const consumerDependencies = consumerReport(installation, json('package-lock.json'));
  const modules = join(root, 'node_modules');
  const installed = join(modules, pkg.name);
  assert.ok(existsSync(join(modules, '.bin/web-collector.cmd')));
  const native = {};
  for (const name of ['better-sqlite3', 'impit-win32-x64-msvc', '@crawlee/fs-storage-native-win32-x64-msvc'])
    native[name] = JSON.parse(readFileSync(join(modules, name, 'package.json'))).version;
  const file = 'browser-locks/' + platform + '.json';
  const lockBytes = readFileSync(join(installed, file));
  const lock = JSON.parse(lockBytes);
  assert.deepEqual(lockBytes, readFileSync(file));
  const inputs = nativeInputs(head, run, bytes, platform, installedDigest(installed), lockBytes, native);
  assert.equal(inputs.build, buildDigest(), 'Native TypeScript build differs from the packed build');
  // Check both failure directions in a disposable copy. Keep the package
  // that runs the real collection cases unchanged.
  const copy = join(root, 'diagnostic');
  cpSync(join(installed, 'dist'), join(copy, 'dist'), { recursive: true });
  cpSync(join(installed, 'package.json'), join(copy, 'package.json'));
  mkdirSync(join(copy, 'browser-locks'));
  cpSync(join(installed, 'browsers.lock.json'), join(copy, 'browsers.lock.json'));
  const diagnostic = [join(copy, 'dist/cli/index.js'), 'doctor'];
  assert.equal(JSON.parse(node(diagnostic)).backends.impit.available, true);
  cpSync(join(installed, file), join(copy, file));
  writeFileSync(join(copy, 'browsers.lock.json'), Buffer.from([0xff]));
  assert.throws(() => node(diagnostic), error => {
    assert.equal(error.status, 2);
    const { impit } = JSON.parse(error.stdout).backends;
    assert.equal(impit.available, false);
    assert.match(impit.reason, /lock is unavailable/);
    return true;
  });
  console.error('Independent HTTP and native browser lock diagnostics passed');
  const cache = join(root, 'browser cache');
  const installer = join(installed, 'scripts/install-browsers.mjs');
  const path = join(cache, 'manifest.json');
  node([installer, '--cache-dir', cache]);
  const manifest = readFileSync(path);
  node([installer, '--cache-dir', cache]);
  assert.deepEqual(readFileSync(path), manifest);
  const { directory, build } = JSON.parse(manifest).camoufox;
  const inventory = [...Object.keys(lock.builds[build].files), 'version.json'];
  const baseline = inventory.map(name => lstatSync(join(directory, name), { bigint: true }));
  const version = readFileSync(join(directory, 'version.json'));
  let doctor;
  try {
    doctor = JSON.parse(command(process.execPath,
      [join(installed, 'dist/cli/index.js'), 'doctor', '--browser-manifest', path],
      false, { ...process.env, NODE_DEBUG: 'collector-doctor' }));
  } catch (error) {
    if (error.status === 2) {
      const failed = JSON.parse(error.stdout);
      for (const [name, info] of Object.entries(failed.backends))
        console.error(name, 'available:', info.available, 'guard:', info.request_guard_verified);
      if (!failed.backends.camoufox.available) {
        // Compare across the whole diagnostic, including browser shutdown.
        // Only print inventory ordinals and categories, never user paths.
        for (const [i, name] of inventory.entries()) {
          const file = join(directory, name);
          const stat = lstatSync(file, { bigint: true });
          const changes = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs']
            .filter(k => baseline[i][k] !== stat[k]);
          if (!changes.length) continue;
          assert.ok(stat.isFile());
          const content = readFileSync(file);
          const same = name === 'version.json' ? version.equals(content)
            : createHash('sha256').update(content).digest('hex') === lock.builds[build].files[name];
          console.error('Camoufox inventory', i, changes, 'content matches:', same);
          assert.ok(same);
        }
        try { node([resolve('.github/ci/browser-diagnostic.mjs'), installed, path]); }
        catch { console.error('Native diagnostic did not complete'); }
      }
      throw new Error('Installed CLI doctor failed');
    }
    throw error;
  }
  const probes = probeEvidence(doctor, JSON.parse(manifest), lock, 'chromium-headless', platform);
  // Windows keeps loaded native libraries locked until their process exits.
  const outcome = JSON.parse(node([resolve('.github/ci/native-cases.mjs'), installed, root, path]));
  const { rows } = outcome;
  env.sqlite = outcome.sqlite;
  assert.deepEqual(readFileSync(path), manifest);
  assert.deepEqual(readFileSync(archive), bytes);
  assert.equal(installedDigest(installed), inputs.build);
  await sleep(1500);
  const remainingProcesses = JSON.parse(command('pwsh', ['-NonInteractive', '-NoProfile', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $prefix = (Get-Location).Path + '\'
    $all = Get-CimInstance Win32_Process
    if (!($all | Where-Object ProcessId -eq $PID)) { throw 'Incomplete process inventory' }
    @($all | Where-Object {
      ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) -or
      ($_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains($prefix))
    }).Count
  `]));
  const runs = join(root, '采集 data', 'runs');
  // Uninstall must preserve the journal as well as both delivery projections.
  // Compare digests so a mismatch never prints file contents in an assertion.
  const state = () => readdirSync(runs).sort().map(id => [id,
    ...['run.sqlite', 'events.jsonl', 'records.jsonl', 'state.json'].map(file =>
      createHash('sha256').update(readFileSync(join(runs, id, file))).digest('hex'))]);
  const journals = state();
  assert.equal(journals.length, rows.length);
  npm('uninstall', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', pkg.name);
  for (const entry of [installed, ...['', '.cmd', '.ps1'].map(ext => join(modules, '.bin/web-collector' + ext))])
    assert.equal(lstatSync(entry, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(readFileSync(path), manifest);
  assert.deepEqual(state(), journals);
  report = { inputs, host: env, probes, rows, attempt, consumerDependencies, cleanup: { remainingProcesses, uninstalled: true } };
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
report.cleanup.removed = !existsSync(root);
console.log(JSON.stringify(report));
verifyCheckout(head);
checkNative(report, report.inputs, attempt, JSON.parse(readFileSync('browser-locks/' + platform + '.json')));
