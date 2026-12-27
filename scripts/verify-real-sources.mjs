// Opt-in, local only. Never run live site access in a public workflow.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { buildDigest, testsDigest } from '../.github/ci/core.mjs';
import { verifyCheckout } from '../.github/ci/checkout.mjs';
import { publicReceipt, verifyReceipt } from '../.github/ci/a07.mjs';
import { collect, versions } from '../dist/index.js';
import { decodeJson } from './install-browsers.mjs';
import { evaluateSamples, replaySample, stop } from './practice-evidence.mjs';
import { PracticeFiles } from './practice-files.mjs';
import { permission, remainingWindow } from './practice-permission.mjs';
import { maximumIntervalMs, minimumIntervalMs, minimumPreflightMs } from './practice-plan.mjs';
import { configuration, digest, plan } from './practice-source.mjs';
import { verifyPackagedBuild } from './architecture.mjs';

function argumentsForRun() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    'browser-manifest': { type: 'string' }, 'data-dir': { type: 'string' },
    report: { type: 'string' }, 'check-sha256': { type: 'string' }, live: { type: 'boolean' },
    'signing-key': { type: 'string' }, 'public-receipt': { type: 'string' },
  } });
  assert.equal(tokens.length, Object.keys(values).length);
  assert.equal(values.live === true, values['check-sha256'] === undefined);
  if (!values.live) assert.match(values['check-sha256'], /^[a-f0-9]{64}$/);
  const key = values['signing-key'], output = values['public-receipt'];
  if (key !== undefined || output !== undefined) {
    assert.ok(!values.live && !process.env.CI && !process.env.GITHUB_ACTIONS);
    assert.ok(isAbsolute(key) && isAbsolute(output) && !existsSync(output));
  }
  return values;
}
const git = name => execFileSync('git', ['rev-parse', name], { encoding: 'utf8' }).trim();
const iso = text => {
  assert.equal(new Date(text).toISOString(), text);
  return Date.parse(text);
};
const receipt = bytes => decodeJson(bytes, 'private practice report', false);

function packageIdentity() {
  const npm = process.env.npm_execpath;
  const args = ['pack', '--ignore-scripts', '--offline', '--dry-run', '--json'];
  const packed = receipt(execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args,
    { maxBuffer: 4 * 1024 * 1024, timeout: 120000 }));
  assert.equal(packed.length, 1);
  const [{ name, version, integrity, files }] = packed;
  assert.equal(name, 'web-collector-core');
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  verifyPackagedBuild(process.cwd(), files, process.cwd());
  return { name, version, integrity, files: files.length };
}

// Read the local review key only after an externally pinned offline replay.
// The fixed public key also checks that the operator chose the correct key.
function issue(result, pin, keyPath, output) {
  const card = publicReceipt(result, pin);
  const body = Buffer.from(JSON.stringify(card));
  assert.equal(process.platform, 'linux');
  assert.ok(!realpathSync(keyPath).startsWith(realpathSync('.') + sep));
  const fd = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let signature;
  try {
    const info = fstatSync(fd);
    assert.ok(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      (info.mode & 0o077) === 0 && info.size > 0 && info.size < 4096);
    const key = createPrivateKey(readFileSync(fd));
    assert.equal(key.asymmetricKeyType, 'ed25519');
    signature = sign(null, body, key);
  } finally { closeSync(fd); }
  const token = body.toString('base64url') + '.' + signature.toString('base64url');
  verifyReceipt(token, { ...result.inputs, integrity: result.inputs.package.integrity, checkedAt: new Date().toISOString() });
  verifyCheckout(result.inputs.head);
  writeFileSync(output, token + '\n', { flag: 'wx', mode: 0o600 });
}

let stage = 'setup';
async function main() {
  const { 'data-dir': data_dir, 'browser-manifest': browser_manifest, report, 'check-sha256': expected,
    'signing-key': keyPath, 'public-receipt': output } = argumentsForRun();
  assert.ok([data_dir, browser_manifest, report].every(path => path && isAbsolute(path)));
  const head = git('HEAD');
  verifyCheckout(head);
  const platform = process.platform + '-' + process.arch;
  assert.ok(['linux-arm64', 'linux-x64', 'win32-x64'].includes(platform));
  const http = readFileSync('browsers.lock.json', 'utf8');
  const browser = platform === 'linux-x64' ? http : readFileSync('browser-locks/' + platform + '.json', 'utf8');
  assert.equal(JSON.parse(browser).platform, platform);
  const runtime = { http, browser, versions: versions() };
  const files = new PracticeFiles();
  function inputs() {
    return { head, tree: git('HEAD^{tree}'), build: buildDigest(), tests: testsDigest(), platform, versions: versions(),
      package: packageIdentity(),
      dependencies: digest(readFileSync('package-lock.json')), manifest: digest(files.read(browser_manifest, 1048576)),
      browser: digest(browser), http: digest(http) };
  }
  let document, sha256;
  if (expected !== undefined) {
    const bytes = files.read(report, 1048576);
    sha256 = digest(bytes);
    assert.equal(sha256, expected);
    document = receipt(bytes);
    assert.ok(document?.permission && Array.isArray(document.permission.entries) && Array.isArray(document.samples));
  } else {
    assert.ok(!process.env.CI && !process.env.GITHUB_ACTIONS && !existsSync(report));
    assert.ok(!process.env.NODE_TLS_REJECT_UNAUTHORIZED && !process.env.NODE_USE_ENV_PROXY);
    assert.ok(!Object.keys(process.env).some(name => /^(?:https?|all)_proxy$/i.test(name)));
    if (!existsSync(data_dir)) mkdirSync(data_dir, { mode: 0o700 });
    const info = lstatSync(data_dir);
    assert.ok(info.isDirectory() && readdirSync(data_dir).length === 0);
    if (process.platform !== 'win32') assert.ok(info.uid === process.getuid() && (info.mode & 0o077) === 0);
  }
  stage = 'build';
  const before = inputs();
  if (document) assert.deepEqual(document.inputs, before);
  stage = 'permission';
  const policy = await permission(data_dir, expected === undefined ? { live: true } : { saved: document.permission }, files);
  assert.ok(Number.isInteger(policy.interval) && policy.interval >= minimumIntervalMs && policy.interval <= maximumIntervalMs);
  assert.ok(iso(policy.checked) - iso(policy.started) >= minimumPreflightMs(policy.interval));
  const samples = [];
  for (const spec of plan) {
    stage = 'trial ' + (samples.length + 1);
    const previous = samples.at(-1)?.finished_at ?? policy.checked;
    let id, stream;
    if (expected !== undefined) {
      id = document.samples[samples.length].run_id;
    } else {
      await sleep(policy.interval + 100);
      const { source, request } = configuration(spec, policy.interval);
      files.recheck();
      const remaining = remainingWindow(policy.started, previous, policy.interval, Date.now());
      stream = await Array.fromAsync(collect(request, { source, data_dir, browser_manifest,
        signal: AbortSignal.timeout(remaining) }));
      id = stream[0].run_id;
    }
    const row = await replaySample(data_dir, id, spec, policy.interval, runtime, stream, files);
    const remaining = remainingWindow(policy.started, previous, policy.interval, iso(row.started_at));
    assert.ok(iso(row.finished_at) - iso(row.started_at) <= remaining);
    samples.push(row);
    console.error(row.kind, row.mode, row.repeat, row.valid_content ? 'CONTENT' : row.code ?? 'INVALID', row.http);
    if (stop(row)) break;
  }
  stage = 'evidence';
  assert.deepEqual(readdirSync(join(data_dir, 'runs')).sort(), samples.map(s => s.run_id).sort());
  verifyCheckout(head);
  assert.deepEqual(inputs(), before);
  files.recheck();
  const result = { inputs: before, permission: policy, samples, ...evaluateSamples(samples) };
  if (expected !== undefined) assert.deepEqual(document, result);
  else {
    const bytes = JSON.stringify(result, null, 2) + '\n';
    writeFileSync(report, bytes, { flag: 'wx', mode: 0o600 });
    sha256 = digest(bytes);
  }
  if (output) {
    stage = 'attestation';
    assert.equal(digest(files.read(report, 1048576)), expected);
    files.recheck();
    issue(result, expected, keyPath, output);
  }
  console.log(JSON.stringify({ sha256, head, a07: result.a07, acceptance: result.acceptance, aggregate: result.aggregate }));
  return result.acceptance === 'PASS' ? 0 : 1;
}

// Do not dump assertion operands, local paths, environment or untrusted content.
process.exitCode = 2;
main().then(code => { process.exitCode = code; }, () => {
  console.error('Practice verification failed at ' + stage + '. No pass. Keep the local journals for review.');
});
