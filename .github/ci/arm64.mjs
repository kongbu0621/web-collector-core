// P1 only. The GitHub Linux x64 job never reads this directory or result.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { machine, release } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { verifyCheckout } from './checkout.mjs';
import { runBrowserChecks, verifyBrowsers } from './browsers.mjs';
import { checkCount, sha, withEvidenceFiles } from './evidence.mjs';
import { checkBrowserConsumer, checkPack, reviewConsumer } from './report.mjs';
import policy from './pr21.json' with { type: 'json' };

const platform = 'linux-arm64';
const name = 'arm64.json';
const npm = (...args) => execFileSync('npm', args, { maxBuffer: 4 * 1024 * 1024, timeout: 120000 });

// The digest authenticates the selected bytes only relative to the saved
// pin. Also reject contradictory fields and another platform's installation.
export function readArm64(bytes, tools) {
  const receipt = decodeJson(bytes, 'P1 ARM64 receipt', false, checkCount);
  const { environment, browsers, pack } = receipt;
  assert.deepEqual(receipt, { environment, browsers, pack });
  assert.deepEqual(environment, { ...tools, machine: 'aarch64', lock: sha(readFileSync('package-lock.json')),
    os: environment.os, utc: environment.utc });
  assert.match(environment.os, /^Linux \d+\.\d+[\w.+-]*$/);
  assert.match(environment.python, /^Python 3\.\d+\.\d+$/);
  assert.match(environment.npm, /^\d+\.\d+\.\d+$/);
  assert.equal(new Date(environment.utc).toISOString(), environment.utc);
  const { inputs, probes, hashes, consumer } = browsers;
  assert.deepEqual(browsers, { inputs, attempt: '1', probes, hashes, consumer });
  const { package: filename, sha256, browserProbes, consumerDependencies, consumerNotices, files, buildFiles, assets } = consumer;
  assert.deepEqual(consumer, { status: 'PASS', package: filename, sha256, browserProbes, consumerDependencies, consumerNotices,
    files, buildFiles, assets, inspectedRuns: 22, checks: [...policy.consumer, ...policy.browserConsumer] });
  const review = reviewConsumer(consumerDependencies, platform, consumerNotices);
  assert.equal(review.status, 'PASS', 'Review the ARM64 consumer resolution before accepting it');
  return receipt;
}

async function main(dir, expected) {
  assert.ok(dir && isAbsolute(dir) && process.argv.length <= 4, 'Expected absolute output path and optional receipt');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  verifyCheckout(head);
  assert.equal(process.versions.node, readFileSync('.nvmrc', 'utf8').trim());
  const tools = { tree: git('rev-parse', 'HEAD^{tree}'),
    python: execFileSync('python3', ['--version'], { encoding: 'utf8' }).trim(), npm: npm('--version').toString().trim() };
  if (expected === undefined) {
    assert.equal(process.platform + '-' + process.arch, platform);
    assert.equal(machine(), 'aarch64');
    mkdirSync(dir, { mode: 0o700 });
    const environment = { ...tools, machine: machine(), os: 'Linux ' + release(), lock: sha(readFileSync('package-lock.json')),
      utc: new Date().toISOString() };
    const browsers = await runBrowserChecks(dir, head, environment.utc, '1', platform);
    const pack = decodeJson(npm('pack', '--ignore-scripts', '--pack-destination', dir, '--json'), 'pack', false);
    writeFileSync(join(dir, name), JSON.stringify({ environment, browsers, pack }) + '\n', { flag: 'wx', mode: 0o600 });
  }
  const result = withEvidenceFiles(dir, read => {
    const bytes = read(name);
    if (expected !== undefined) assert.equal(sha(bytes), expected, 'ARM64 receipt differs');
    const { environment, browsers, pack } = readArm64(bytes, tools);
    const summary = verifyBrowsers(browsers, read, head, environment.utc, '1', platform);
    checkPack(pack);
    assert.equal(pack.length, 1);
    const [pkg] = pack;
    assert.equal(pkg.filename, 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz');
    const tar = read(pkg.filename);
    assert.equal(tar.length, pkg.size);
    assert.equal(pkg.integrity, 'sha512-' + createHash('sha512').update(tar).digest('base64'));
    const consumer = checkBrowserConsumer(browsers.consumer, tar, { probes: summary.probes, pkg, platform });
    consumer.review = reviewConsumer(browsers.consumer.consumerDependencies, platform, browsers.consumer.consumerNotices);
    verifyCheckout(head);
    return { platform, head, environment, summary, consumer, sha256: sha(bytes), status: 'PASS' };
  });
  console.log(JSON.stringify(result));
}

if (import.meta.main) await main(...process.argv.slice(2));
