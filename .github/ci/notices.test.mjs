import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consumerReport, inspectConsumer } from '../../scripts/dependency-inventory.mjs';
import { checkInventory, checkResolution, reviewConsumer } from './report.mjs';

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
const lock = read('package-lock.json');
const packages = Object.entries(lock.packages);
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

test('Resolution drift cannot hide omitted native packages or altered notices on relocated known archives', () => {
  for (const platform of platforms) {
    const deps = resolution(platform);
    const base = observed(deps);
    const resolved = new Map(packages.filter(([path]) => path && !deps.sourceOnly.includes(path)));
    for (const row of deps.differences) resolved.set(row.path, row);
    const rows = Array.from(resolved, ([path, { version, license, integrity }]) =>
      ({ path, version, license, integrity, installed: !deps.omitted.includes(path) }));
    const check = (items, files) => {
      const report = consumerReport(items, lock);
      checkResolution(report);
      return reviewConsumer(report, platform, { platform, packages: files }).status;
    };
    assert.equal(check(rows, base), 'PASS');
    const native = rows.find(r => r.path.startsWith('node_modules/impit-') && r.installed);
    const drift = rows.map(r => r.path === 'node_modules/minimatch'
      ? { ...r, version: '11.0.29', integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64') } : r);
    assert.equal(check(drift, base), 'BLOCKED');
    const missing = { ...base };
    delete missing[native.path];
    assert.throws(() => check(drift.map(r => r === native ? { ...r, installed: false } : r), missing),
      /optional platform packages/);
    for (const name of ['type-fest', '@tokenizer/token']) {
      const old = rows.find(r => r.path === 'node_modules/' + name);
      const path = 'node_modules/' + lock.name + '/' + old.path;
      const nested = [...rows, { ...old, path }];
      assert.equal(check(nested, { ...base, [path]: base[old.path] }), 'BLOCKED');
      assert.throws(() => check(nested, { ...base, [path]: [] }), /Installed notices/);
    }
  }
});

test('Offline notice review rejects platform swaps and rehashed omissions of installed binaries', t => {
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
  assert.deepEqual(replay(t, reports), platforms.flatMap(() => ['OK', 'consumer omissions', 'consumer omissions']));
});

test('Offline inventory generation requires direct and transitive dependencies even after recomputing all totals', t => {
  const platform = 'linux-x64', { omitted } = resolution(platform);
  const reports = [null, 'node_modules/impit', 'node_modules/@apify/consts',
    'node_modules/playwright/node_modules/playwright-core'].map(exclude => {
    const rows = packages.filter(([path]) => path && path !== exclude).map(([path, { version, license, integrity }]) =>
      ({ path, version, license, integrity, installed: !omitted.includes(path) }));
    const consumerDependencies = consumerReport(rows, lock);
    return { status: 'PASS', consumerDependencies,
      consumerNotices: { platform, packages: observed(consumerDependencies) } };
  });
  assert.deepEqual(replay(t, reports), ['OK', 'consumer direct dependency: impit',
    'consumer dependency: @apify/consts', 'consumer exact dependency: playwright-core']);
});

function replay(t, reports) {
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
  return result.trim().split(/\r?\n/);
}

function installedFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notice-consumer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tar = Buffer.from('fixture');
  const integrity = 'sha512-' + createHash('sha512').update(tar).digest('base64');
  const pkg = { name: 'fixture', version: '1.0.0', license: 'MIT', files: ['LICENSE', 'docs'],
    dependencies: { '@scope/leaf': '1.0.0' } };
  const root = 'node_modules/fixture', path = root + '/node_modules/@scope/leaf';
  const leaf = { name: '@scope/leaf', version: '1.0.0', license: 'MIT', integrity,
    resolved: 'https://registry.npmjs.org/@scope/leaf/-/leaf-1.0.0.tgz' };
  const lock = { lockfileVersion: 3, packages: { [root]: { ...pkg, integrity }, [path]: leaf } };
  mkdirSync(join(dir, path, 'doc'), { recursive: true });
  const source = join(dir, 'checkout');
  for (const folder of [source, join(dir, root)]) {
    mkdirSync(join(folder, 'docs'), { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(folder, 'LICENSE'), 'MIT');
    writeFileSync(join(folder, 'docs/NOTICE'), 'abc');
  }
  writeFileSync(join(dir, path, 'package.json'), JSON.stringify(leaf));
  const file = join(dir, path, 'doc/LICENSE.md');
  writeFileSync(file, 'abc');
  const packages = {}, catalog = { differences: [] };
  const check = (base = dir) => inspectConsumer(base, lock, pkg, tar, { packages }, source, catalog);
  return { check, dir, root: join(dir, root), path, file, leaf, packages, catalog, lock };
}

test('Installed platform selectors match the consumer lock before the compact receipt is issued', t => {
  const { check, dir, path, leaf } = installedFixture(t);
  const save = pin => writeFileSync(join(dir, path, 'package.json'), JSON.stringify(pin));
  for (const [key, value] of Object.entries({ os: 'linux', cpu: 'arm64', libc: 'glibc' })) {
    leaf[key] = [value];
    for (const other of [undefined, null, value, [], ['other']]) {
      save({ ...leaf, [key]: other });
      assert.throws(check, new RegExp(path + ' ' + key));
    }
    save(leaf);
    check();
    delete leaf[key];
    assert.throws(check, new RegExp(path + ' ' + key));
    save(leaf);
  }
  check();
});

test('Known archive metadata follows nested copies and omitted packages even if local locks agree', t => {
  const { check, dir, path, leaf, packages, catalog, lock } = installedFixture(t);
  const save = () => writeFileSync(join(dir, path, 'package.json'), JSON.stringify(leaf));
  const moved = 'node_modules/@scope/leaf';
  packages[moved] = { ...leaf };
  check();
  for (const [key, value] of Object.entries({ os: ['linux'], cpu: ['arm64'], libc: ['glibc'],
    dependencies: { fixture: '1.0.0' }, optionalDependencies: { other: '*' } })) {
    leaf[key] = value;
    save();
    assert.throws(check, new RegExp(path + ' ' + key));
    delete leaf[key];
  }
  leaf.dependencies = null;
  save();
  assert.throws(check, /leaf dependencies/);
  delete leaf.dependencies;
  save();
  lock.packages[moved] = { ...leaf, optional: true, cpu: ['x64'] };
  assert.throws(check, new RegExp(moved + ' cpu'));
  delete lock.packages[moved];
  delete packages[moved];
  catalog.differences.push({ path: moved, integrity: leaf.integrity });
  leaf.os = ['linux'];
  save();
  assert.throws(check, new RegExp(path + ' os'));
  catalog.selectors = { [moved]: { os: ['linux'] } };
  check();
});

test('Consumer installation compares the complete project file set and bytes at every inspection', t => {
  const { check, root } = installedFixture(t);
  const original = check();
  const file = join(root, 'docs/NOTICE');
  writeFileSync(file, 'xyz');
  assert.throws(check, /Installed project/);
  writeFileSync(file, 'abc');
  writeFileSync(join(root, 'extra'), 'extra');
  assert.throws(check, /Installed project/);
  unlinkSync(join(root, 'extra'));
  unlinkSync(join(root, 'LICENSE'));
  assert.throws(check, /Installed project/);
  writeFileSync(join(root, 'LICENSE'), 'MIT');
  if (process.platform !== 'win32') {
    unlinkSync(file);
    symlinkSync(join(root, '../../checkout/docs/NOTICE'), file);
    assert.throws(check, /Installed project/);
    unlinkSync(file);
    writeFileSync(file, 'abc');
  }
  assert.deepEqual(check(), original);
});

test('Consumer notice traversal only skips separately inventoried dependency roots', t => {
  const { check, dir, path } = installedFixture(t);
  mkdirSync(join(dir, path, 'doc/node_modules'));
  writeFileSync(join(dir, path, 'doc/node_modules/NOTICE'), 'extra');
  assert.deepEqual(check().consumerNotices.packages[path].map(row => row.name),
    ['doc/LICENSE.md', 'doc/node_modules/NOTICE']);
  mkdirSync(join(dir, path, 'node_modules/.hidden'), { recursive: true });
  assert.throws(check, /Unlisted installation/);
});

test('Consumer installation reads nested notices from disk and verifies the registry before reporting', t => {
  const { check, dir, path, file, leaf } = installedFixture(t);
  const first = check();
  assert.equal(first.consumerNotices.platform, process.platform + '-' + process.arch);
  const linked = join(dir, 'linked');
  mkdirSync(linked);
  symlinkSync(join(dir, 'node_modules'), join(linked, 'node_modules'), 'junction');
  assert.throws(() => check(linked), /node_modules/);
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
