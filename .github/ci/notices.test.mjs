import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consumerReport } from '../../scripts/dependency-inventory.mjs';
import { checkInventory, reviewConsumer } from './report.mjs';

test('Installed licence notices exactly match pinned archives including nested terms and optional binaries', () => {
  const data = JSON.parse(execFileSync(process.execPath, ['scripts/verify-dependencies.mjs']));
  checkInventory(data);
  const lookup = (r, name) => r.packages.find(p => p.path === 'node_modules/' + name);
  const names = name => lookup(data, name).notices.map(n => n.name);
  assert.deepEqual(names('type-fest'), ['license-cc0', 'license-mit']);
  assert.deepEqual(names('emoji-regex'), ['LICENSE-MIT.txt']);
  assert.ok(names('ua-parser-js').includes('dist/icons/color/LICENSE.md'));
  assert.ok(names('undici').includes('lib/web/fetch/LICENSE'));
  assert.ok(names('@vladfrangu/async_event_emitter').includes('THIRD_PARTY_LICENSE.md'));
  for (const mutate of [
    (r, p) => p.notices.pop(),
    (r, p) => p.notices.push(p.notices[0]),
    (r, p) => p.notices[1].name = '../LICENSE',
    (r, p) => p.notices[0].sha256 = 'a'.repeat(64),
    (r, p) => p.notices[0].sha256 = p.notices[1].sha256,
    r => r.lock_sha256 = 'b'.repeat(64),
    r => lookup(r, 'ua-parser-js').notices.pop(),
    r => { lookup(r, 'impit-linux-' + r.architecture + '-gnu').installed = false; r.installed--; },
    r => { lookup(r, 'impit-win32-x64-msvc').installed = true; r.installed++; },
    r => r.redistribution_clearance = 'PASS',
  ]) {
    const copy = structuredClone(data);
    mutate(copy, lookup(copy, 'type-fest'));
    assert.throws(() => checkInventory(copy));
  }
});

const read = path => JSON.parse(readFileSync(path));
const catalog = read('docs/evidence/v01-consumer-notices.json');
const packages = Object.entries(read('package-lock.json').packages);
const platforms = ['linux-x64', 'linux-arm64', 'win32-x64'];

function resolution(platform) {
  const [os, cpu] = platform.split('-');
  const omitted = packages.filter(([, p]) => p.os?.[0] && (p.os[0] !== os ||
    p.cpu?.[0] !== cpu || p.libc?.[0] === 'musl')).map(([key]) => key).sort();
  return { sourceOnly: [...catalog.sourceOnly], differences: structuredClone(catalog.differences), omitted };
}

function observed(deps) {
  const files = read('docs/evidence/v01-npm-notices.json').packages;
  for (const row of deps.differences) files[row.path] = structuredClone(catalog.packages[row.path]);
  for (const path of [...deps.sourceOnly, ...deps.omitted]) delete files[path];
  return files;
}

test('Consumer review distinguishes new resolutions and checks the correct native optional tree', () => {
  for (const platform of platforms) {
    const deps = resolution(platform);
    const check = () => reviewConsumer(deps, platform, { platform, packages: observed(deps) });
    assert.equal(check().status, 'PASS');
    for (const change of [d => d.differences[0].version += '-new', d => d.differences[0].license += '-changed',
      d => d.differences[0].integrity += 'x', d => d.sourceOnly.pop(), d => d.differences.pop()]) {
      const altered = structuredClone(deps);
      change(altered);
      assert.equal(reviewConsumer(altered, platform, { platform, packages: observed(altered) }).status, 'BLOCKED');
    }
    deps.omitted.pop();
    assert.throws(check, /optional platform packages/);
  }
});

test('Consumer notices bind every installed owner and reject another platform even with empty licence lists', () => {
  for (const platform of platforms) {
    const deps = resolution(platform), files = observed(deps);
    const check = notices => reviewConsumer(deps, platform, { platform, packages: notices });
    for (const other of platforms) if (other !== platform) assert.throws(() => check(observed(resolution(other))));
    for (const value of [undefined, {}, [], { ...files, [deps.omitted[0]]: [] }, { ...files, [deps.sourceOnly[0]]: [] }])
      assert.throws(() => check(value));
    assert.deepEqual(files['node_modules/impit'], []);
    delete files['node_modules/impit'];
    assert.throws(() => check(files));
  }
});

test('Consumer notices compare content, path and multiplicity for source and independently resolved packages', () => {
  const deps = resolution('linux-x64');
  const check = files => reviewConsumer(deps, 'linux-x64', { platform: 'linux-x64', packages: files });
  const original = observed(deps);
  for (const path of ['node_modules/type-fest', 'node_modules/ua-parser-js', 'node_modules/@tokenizer/token']) {
    for (const mutate of [rows => rows.pop(), rows => rows.push(rows[0]),
      rows => rows[0].name = 'LICENSE.other', rows => rows[0].sha256 = 'a'.repeat(64)]) {
      const copy = structuredClone(original);
      mutate(copy[path]);
      assert.throws(() => check(copy));
    }
  }
  assert.equal(check(original).noticeFiles, Object.values(original).flat().length);
});

test('Unreviewed consumer resolutions cannot hide changed notices in other installed dependencies', () => {
  const deps = resolution('win32-x64'), files = observed(deps);
  deps.differences[0].version += '-new';
  const check = () => reviewConsumer(deps, 'win32-x64', { platform: 'win32-x64', packages: files });
  assert.equal(check().status, 'BLOCKED');
  files['node_modules/undici'].pop();
  assert.throws(check);
});

test('Offline notice review rejects platform swaps and rehashed omissions of installed binaries', t => {
  const lock = read('package-lock.json');
  const reports = [];
  for (const platform of platforms) {
    const deps = resolution(platform);
    const wrong = platforms.find(name => name !== platform);
    assert.throws(() => reviewConsumer(deps, platform, { platform: wrong, packages: observed(deps) }),
      /notice platform/);
    // A source lock fixture needs no network, npm cache or tarballs. Supply
    // matching totals, files and tree digest even for the incorrect omissions.
    const fixture = (omitted, host = platform) => {
      const rows = packages.filter(([path]) => path).map(([path, { version, license, integrity }]) =>
        ({ path, version, license, integrity, installed: !omitted.includes(path) }));
      const consumerDependencies = consumerReport(rows, lock);
      return { status: 'PASS', consumerDependencies,
        consumerNotices: { platform: host, packages: observed(consumerDependencies) } };
    };
    const native = packages.find(([path]) => path.startsWith('node_modules/impit-') && !deps.omitted.includes(path));
    reports.push(fixture(deps.omitted), fixture(deps.omitted, wrong), fixture([...deps.omitted, native[0]]));
  }
  const dir = mkdtempSync(join(tmpdir(), 'notice-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  reports.forEach((doc, i) => writeFileSync(join(dir, i + '.json'), JSON.stringify(doc)));
  const result = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-IB', '-c', `
import json, runpy, sys
from pathlib import Path
review = runpy.run_path('scripts/review-archives.py')['review_consumer']
packages = json.loads(Path('package-lock.json').read_bytes())['packages']
notices = json.loads(Path('docs/evidence/v01-npm-notices.json').read_bytes())['packages']
for i in range(int(sys.argv[2])):
    try:
        review(Path(sys.argv[1]) / f'{i}.json', packages, notices, None)
        print('OK')
    except ValueError as e:
        print(e)
`, dir, String(reports.length)], { encoding: 'utf8', timeout: 15000 });
  assert.deepEqual(result.trim().split(/\r?\n/), platforms.flatMap(() => ['OK', 'consumer omissions', 'consumer omissions']));
});

test('Consumer installation reads nested notices from disk and verifies the registry before reporting', async t => {
  const { inspectConsumer } = await import('../../scripts/dependency-inventory.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'notice-consumer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tar = Buffer.from('fixture');
  const integrity = 'sha512-' + createHash('sha512').update(tar).digest('base64');
  const pkg = { name: 'fixture', version: '1.0.0', license: 'MIT', dependencies: { '@scope/leaf': '1.0.0' } };
  const root = 'node_modules/fixture', path = root + '/node_modules/@scope/leaf';
  const leaf = { name: '@scope/leaf', version: '1.0.0', license: 'MIT', integrity,
    resolved: 'https://registry.npmjs.org/@scope/leaf/-/leaf-1.0.0.tgz' };
  const lock = { lockfileVersion: 3, packages: { [root]: { ...pkg, integrity }, [path]: leaf } };
  mkdirSync(join(dir, path, 'doc'), { recursive: true });
  writeFileSync(join(dir, root, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(dir, path, 'package.json'), JSON.stringify(leaf));
  const file = join(dir, path, 'doc/LICENSE.md');
  writeFileSync(file, 'abc');
  const check = () => inspectConsumer(dir, lock, pkg, tar, { packages: {} });
  const first = check();
  assert.equal(first.consumerNotices.platform, process.platform + '-' + process.arch);
  const linked = join(dir, 'linked');
  mkdirSync(linked);
  symlinkSync(join(dir, 'node_modules'), join(linked, 'node_modules'), 'junction');
  assert.throws(() => inspectConsumer(linked, lock, pkg, tar, { packages: {} }), /node_modules/);
  assert.deepEqual(first.consumerNotices.packages, { [path]: [
    { name: 'doc/LICENSE.md', sha256: createHash('sha256').update('abc').digest('hex') },
  ] });
  writeFileSync(file, 'xyz');
  assert.deepEqual(check().consumerDependencies, first.consumerDependencies);
  assert.notDeepEqual(check().consumerNotices, first.consumerNotices);
  const original = leaf.resolved;
  for (const url of ['https://example.org/leaf.tgz', original + '?extra', original.replace('/@scope/', '/')]) {
    leaf.resolved = url;
    assert.throws(check, /registry source/);
  }
  leaf.resolved = original;
  writeFileSync(file, '');
  assert.throws(check, /notice size/);
  if (process.platform !== 'win32') {
    unlinkSync(file);
    symlinkSync(join(dir, path, 'package.json'), file);
    assert.throws(check, /Linked installed entry/);
  }
});
