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
import { sha } from './core.mjs';
import { checkBrowserConsumer, checkPack, reviewConsumer } from './report.mjs';

const [dir, expected] = process.argv.slice(2);
assert.ok(dir && isAbsolute(dir) && process.argv.length <= 4, 'Expected absolute output path and optional receipt');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
const platform = 'linux-arm64';
const name = 'arm64.json';
const read = file => readFileSync(join(dir, file));
const npm = (...args) => execFileSync('npm', args, { maxBuffer: 4 * 1024 * 1024, timeout: 120000 });
verifyCheckout(head);

function replay(bytes) {
  const { environment, browsers, pack } = decodeJson(bytes, 'P1 ARM64 receipt', false);
  assert.equal(environment.tree, tree);
  assert.equal(environment.machine, 'aarch64');
  assert.equal(environment.lock, sha(readFileSync('package-lock.json')));
  assert.match(environment.os, /^Linux \S+$/);
  assert.match(environment.python, /^Python 3\.\d+\.\d+$/);
  assert.match(environment.npm, /^\d+\.\d+\.\d+$/);
  assert.equal(new Date(environment.utc).toISOString(), environment.utc);
  const summary = verifyBrowsers(browsers, dir, head, environment.utc, '1', platform);
  checkPack(pack);
  assert.equal(pack.length, 1);
  const [pkg] = pack;
  assert.equal(pkg.filename, 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz');
  const tar = read(pkg.filename);
  assert.equal(tar.length, pkg.size);
  assert.equal(pkg.integrity, 'sha512-' + createHash('sha512').update(tar).digest('base64'));
  const consumer = checkBrowserConsumer(browsers.consumer, tar, { probes: summary.probes, pkg });
  consumer.review = reviewConsumer(browsers.consumer.consumerDependencies, platform, browsers.consumer.consumerNotices);
  verifyCheckout(head);
  console.log(JSON.stringify({ platform, head, environment, summary, consumer, sha256: sha(bytes), status: 'PASS' }));
}

if (expected !== undefined) {
  const bytes = read(name);
  assert.equal(sha(bytes), expected, 'ARM64 receipt differs');
  replay(bytes);
} else {
  assert.equal(process.platform + '-' + process.arch, platform);
  assert.equal(machine(), 'aarch64');
  assert.equal(process.versions.node, readFileSync('.nvmrc', 'utf8').trim());
  mkdirSync(dir, { mode: 0o700 });
  const environment = { tree, machine: machine(), os: 'Linux ' + release(), lock: sha(readFileSync('package-lock.json')),
    python: execFileSync('python3', ['--version'], { encoding: 'utf8' }).trim(), npm: npm('--version').toString().trim(),
    utc: new Date().toISOString() };
  const browsers = await runBrowserChecks(dir, head, environment.utc, '1', platform);
  const pack = decodeJson(npm('pack', '--ignore-scripts', '--pack-destination', dir, '--json'), 'pack', false);
  writeFileSync(join(dir, name), JSON.stringify({ environment, browsers, pack }) + '\n', { flag: 'wx', mode: 0o600 });
  replay(read(name));
}
