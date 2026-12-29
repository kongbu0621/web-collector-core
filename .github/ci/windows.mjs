import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { machine, release, type } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkUninstalled, consumerVerifier, dataDigest } from '../../scripts/consumer-lifecycle.mjs';
import { checkWindowsHistory } from './windows-consumer.mjs';
import { buildDigest } from './core.mjs';
import { probeEvidence } from '../../scripts/browser-acceptance.mjs';
import { verifyCheckout } from './checkout.mjs';
import { checkCacheReuse, checkLockIsolation } from './native-cache.mjs';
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
  const inspect = consumerVerifier(root, archive, bytes);
  const installation = inspect();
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
  const cache = join(root, 'browser cache');
  const installer = join(installed, 'scripts/install-browsers.mjs');
  const path = join(cache, 'manifest.json');
  node([installer, '--cache-dir', cache]);
  const manifest = checkCacheReuse(node, installer, cache, lock);
  console.error('Offline reuse preserved the pinned browser files');
  const { directory, build } = JSON.parse(manifest).camoufox;
  const inventory = [...Object.keys(lock.builds[build].files), 'version.json'];
  const baseline = inventory.map(name => lstatSync(join(directory, name), { bigint: true }));
  const version = readFileSync(join(directory, 'version.json'));
  // Windows looks up environment names without regard to case. Remove any
  // existing spellings first so Node cannot select a different duplicate.
  const nativeEnv = { ...process.env };
  for (const key of Object.keys(nativeEnv)) {
    if (/^CAMOU_CONFIG_|^(CAMOUFOX_INSTALL_DIR|PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD)$/i.test(key)) delete nativeEnv[key];
  }
  Object.assign(nativeEnv, { Playwright_Skip_Browser_Download: '1', camoufox_install_dir: 'unused',
    camou_config_1: 'stale', Camou_Config_2: 'tail' });
  command(process.execPath, ['-e', `
    const env = process.env;
    if (env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD !== '1' || env.CAMOUFOX_INSTALL_DIR !== 'unused' ||
        env.CAMOU_CONFIG_1 !== 'stale' || env.CAMOU_CONFIG_2 !== 'tail') process.exit(1);
  `], false, nativeEnv);
  let doctor;
  try {
    doctor = JSON.parse(command(process.execPath,
      [join(installed, 'dist/cli/index.js'), 'doctor', '--browser-manifest', path],
      false, { ...nativeEnv, NODE_DEBUG: 'collector-doctor' }));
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
  checkLockIsolation(installed, root, path, doctor);
  console.error('Independent HTTP and native browser lock diagnostics passed with installed manifest');
  // Windows keeps loaded native libraries locked until their process exits.
  const outcome = JSON.parse(command(process.execPath,
    [resolve('.github/ci/native-cases.mjs'), installed, root, path], false, nativeEnv));
  console.error('Windows mixed-case environment verified for installed doctor and native cases');
  const { rows, history } = outcome;
  env.sqlite = outcome.sqlite;
  assert.deepEqual(readFileSync(path), manifest);
  assert.deepEqual(readFileSync(archive), bytes);
  assert.equal(installedDigest(installed), inputs.build);
  await sleep(1500);
  const remaining = () => JSON.parse(command('pwsh', ['-NonInteractive', '-NoProfile', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $prefix = (Get-Location).Path + '\'
    $all = Get-CimInstance Win32_Process
    if (!($all | Where-Object ProcessId -eq $PID)) { throw 'Incomplete process inventory' }
    @($all | Where-Object {
      ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) -or
      ($_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains($prefix))
    }).Count
  `]));
  const data = join(root, '采集 data'), runs = join(data, 'runs');
  // Uninstall must preserve the journal as well as both delivery projections.
  // Compare digests so a mismatch never prints file contents in an assertion.
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  const state = () => ({
    journals: readdirSync(runs).sort().map(id => [id,
      ...['run.sqlite', 'events.jsonl', 'records.jsonl', 'state.json'].map(file => digest(join(runs, id, file)))]),
    sessions: ['impit', 'chromium', 'camoufox'].map(backend =>
      digest(join(data, 'sessions', 'fixture', backend, 'native', 'state.json'))),
  });
  const saved = state();
  assert.equal(saved.journals.length, rows.length);

  assert.equal(remaining(), 0);
  const full = dataDigest(data);
  const offline = ['--ignore-scripts', '--offline', '--no-audit', '--no-fund'];
  function readAndUninstall() {
    assert.deepEqual(inspect(), installation);
    const counts = checkWindowsHistory(data, history, rows);
    assert.equal(dataDigest(data), full, 'Inspect changed consumer data');
    assert.deepEqual(inspect(), installation);
    npm('uninstall', ...offline, pkg.name);
    checkUninstalled(root);
    assert.deepEqual(state(), saved);
    assert.deepEqual(readFileSync(path), manifest);
    assert.equal(dataDigest(data), full, 'Uninstall changed consumer data');
    return counts;
  }
  const initial = readAndUninstall();
  npm('install', ...offline, archive);
  assert.equal(dataDigest(data), full, 'Offline reinstall changed consumer data');
  const reinstalled = readAndUninstall();
  const cleanup = { remainingProcesses: remaining(), uninstalled: true, inspected: { initial, reinstalled } };
  report = { inputs, host: env, probes, rows, attempt, ...installation, cleanup };
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
report.cleanup.removed = !existsSync(root);
console.log(JSON.stringify(report));
verifyCheckout(head);
checkNative(report, report.inputs, attempt, JSON.parse(readFileSync('browser-locks/' + platform + '.json')));
