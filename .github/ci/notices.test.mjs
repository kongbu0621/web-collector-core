import { installation, changeMinimatch } from './consumer-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consumerReport, inspectConsumer } from '../../scripts/dependency-inventory.mjs';
import { sha } from './evidence.mjs';
import { verify, checkInventory, checkResolution, reviewConsumer } from './report.mjs';

import { checkRequiredChildren, matchesReviewedRange } from '../../scripts/dependency-inventory.mjs';

test('A30 resolves reviewed consumer imports after relocation and refuses missing or hidden children', () => {
  const source = JSON.parse(readFileSync('package-lock.json')).packages;
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const review = edit => withNotices(installation(platform, edit), platform);
    for (const [parent, name] of [
      ['minimatch', '@isaacs/nonrecursive-glob-match'], ['minimatch', 'brace-expansion'],
      ['@types/node', 'undici-types'], ['stream-json', 'stream-chain'], ['tldts', 'tldts-core'],
    ]) {
      const path = 'node_modules/' + name;
      const nested = 'node_modules/' + parent + '/' + path;
      const { version, license, integrity } = source[path];
      // A valid source tarball can still be too old for its consumer importer.
      assert.throws(() => review(rows => rows.push({ path: nested, version, license, integrity, installed: true })),
        /Dependency range/);
    }
    const child = 'node_modules/@isaacs/nonrecursive-glob-match';
    const moved = 'node_modules/@crawlee/basic/node_modules/minimatch';
    const relocate = dest => review(rows => {
      rows.find(r => r.path === 'node_modules/minimatch').path = moved;
      rows.find(r => r.path === child).path = dest + '/' + child;
    });
    assert.equal(relocate(moved).status, 'BLOCKED');
    assert.throws(() => relocate('node_modules/glob'), /Missing dependency/);
    assert.throws(() => review(rows => rows.splice(rows.findIndex(r => r.path === child), 1)), /Missing dependency/);
    assert.throws(() => review(rows => rows.splice(rows.findIndex(r =>
      r.path === 'node_modules/glob/node_modules/minimatch'), 1)), /Dependency range minimatch/);
  }
});

test('Reviewed dependency ranges enforce stable lower and upper bounds and require review of new syntax', () => {
  for (const [range, yes, no] of [
    ['^1.1.13', ['1.1.13', '1.2.0', '1.10.0+local'], ['1.1.12', '2.0.0', '1.2.0-rc.1']],
    ['^0.2.2', ['0.2.2', '0.2.3'], ['0.2.1', '0.3.0']],
    ['^0.0.2', ['0.0.2'], ['0.0.1', '0.0.3']],
    ['~8.9.0', ['8.9.0', '8.9.11'], ['8.8.9', '8.10.0']],
    ['>=0.2.2 <0.3', ['0.2.2', '0.2.5'], ['0.2.1', '0.3.0']],
    ['>= 2.1.2 < 3.0.0', ['2.1.2', '2.10.1'], ['2.1.1', '3.0.0']],
    ['>=0.6.0', ['0.6.0', '1.0.0'], ['0.5.9']],
    ['*', ['0.0.0'], ['1.0.0-beta', '1.0', '01.0.0', '1.0.0+_', '9007199254740992.0.0']],
  ]) {
    for (const v of yes) assert.equal(matchesReviewedRange(v, range), true, range + ' ' + v);
    for (const v of no) assert.equal(matchesReviewedRange(v, range), false, range + ' ' + v);
  }
  assert.throws(() => checkRequiredChildren('parent', { dependencies: { child: '1.x' } },
    () => ({ version: '1.0.0' }), { reviewed: true }), /Unreviewed dependency range/);
});

test('A30 resolves each platform binary from its installed loader during drift', () => {
  const lock = JSON.parse(readFileSync('package-lock.json'));
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    for (const loader of ['impit', '@crawlee/fs-storage-native']) {
      const parent = 'node_modules/' + loader;
      const targets = Object.keys(lock.packages[parent].optionalDependencies).map(name => 'node_modules/' + name);
      const review = action => withNotices(installation(platform, rows => {
        changeMinimatch(rows);
        const binary = rows.find(r => r.installed && targets.includes(r.path));
        action(rows, binary, parent + '/' + binary.path);
      }), platform);
      assert.equal(review((_, binary, nested) => binary.path = nested).status, 'BLOCKED');
      assert.throws(() => review((rows, binary) => rows.splice(rows.indexOf(binary), 1)), /native dependency/);
      assert.throws(() => review((rows, binary, nested) => rows.push({
        ...binary, path: nested, version: '0.0.0', integrity: 'sha512-' + Buffer.alloc(64, 98).toString('base64'),
      })), /native dependency/);
    }
  }
});

test('A30 matches unknown archive identities across nested copies', () => {
  const review = change => withNotices(installation('linux-x64', rows => {
    changeMinimatch(rows);
    const pin = rows.find(r => r.path === 'node_modules/minimatch');
    rows.push({ ...pin, path: 'node_modules/web-collector-core/' + pin.path, ...change });
  }), 'linux-x64');
  assert.equal(review({}).status, 'BLOCKED');
  for (const change of [{ version: '0.0.0' }, { license: 'unknown' }, { path: 'node_modules/another' }])
    assert.throws(() => review(change), /Conflicting archive identity/);
});

test('A30 checks the notices of repeated unreviewed archives without approving them', () => {
  const path = 'node_modules/minimatch', nested = 'node_modules/cheerio/' + path;
  const jobs = new Map();
  for (const platform of platforms) {
    const deps = installation(platform, rows => {
      changeMinimatch(rows);
      rows.push({ ...rows.find(r => r.path === path), path: nested });
    });
    const files = observed(deps);
    const check = (first, second, seen) => reviewConsumer(deps, platform, {
      platform, packages: { ...files, [path]: first, [nested]: second },
    }, seen);
    const first = files[path];
    const other = [{ ...first[0], sha256: sha('different') }];
    assert.equal(check(first, structuredClone(first), jobs).status, 'BLOCKED');
    assert.equal(check([], []).status, 'BLOCKED');
    assert.throws(() => check(first, []), /Installed notices/);
    assert.throws(() => check(other, first), /Installed notices/);
    assert.throws(() => check(other, other, jobs), /Installed notices/);
    for (const names of [['NOTICE', 'LICENSE'], ['node_modules/child/LICENSE'], ['bad\0/NOTICE']]) {
      const bad = names.map(name => ({ name, sha256: sha(name) }));
      assert.throws(() => check(bad, bad));
    }
  }
});

test('A30 omits compatible descendants only under omitted ancestors', () => {
  for (const platform of platforms) {
    const hidden = 'node_modules/fsevents';
    const visible = 'node_modules/web-collector-core';
    const leaf = 'node_modules/boolbase';
    const testTree = (parent, installed) => withNotices(installation(platform, rows => {
      const copy = rows.find(row => row.path === leaf);
      for (const path of [parent + '/' + leaf, parent + '/' + leaf + '/' + leaf])
        rows.push({ ...copy, path, installed });
    }), platform);
    assert.equal(testTree(hidden, false).status, 'BLOCKED');
    assert.equal(testTree(visible, true).status, 'BLOCKED');
    assert.throws(() => testTree(hidden, true), /Missing consumer parent/);
    assert.throws(() => testTree(visible, false), /platform packages/);
  }
});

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

function withNotices(deps, platform) {
  const files = observed(deps);
  const source = read('docs/evidence/v01-npm-notices.json').packages;
  for (const row of deps.differences) {
    if (Object.hasOwn(files,row.path) && !files[row.path]) {
      const owner = packages.find(([, pin]) => pin.integrity === row.integrity);
      const delta = catalog.differences.find(p => p.integrity === row.integrity);
      const copy = deps.differences.find(pin => pin.integrity === row.integrity && files[pin.path]);
      files[row.path] = owner ? source[owner[0]] : delta ? catalog.packages[delta.path] : copy ? files[copy.path] : [];
    }
  }
  return reviewConsumer(deps, platform, {platform, packages: files});
}

function resolution(platform) { return installation(platform); }

function observed(deps) {
  const files = read('docs/evidence/v01-npm-notices.json').packages;
  for (const row of deps.differences) files[row.path] = structuredClone(catalog.packages[row.path]);
  for (const path of [...deps.sourceOnly, ...deps.omitted]) delete files[path];
  return files;
}

test('Consumer review distinguishes new resolutions and checks the correct native optional tree', () => {
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const deps = installation(platform);
    const check = () => reviewConsumer(deps, platform, { platform, packages: observed(deps) });
    assert.equal(check().status, 'PASS');
    assert.equal(reviewConsumer(installation(platform, changeMinimatch), platform, { platform, packages: observed(deps) }).status, 'BLOCKED');
    for (const change of [d => d.differences[0].version += '-new', d => d.differences[0].license += '-changed',
      d => d.differences[0].integrity += 'x', d => d.sourceOnly.pop(), d => d.differences.pop()]) {
      const altered = structuredClone(deps);
      change(altered);
      assert.throws(() => reviewConsumer(altered, platform, { platform, packages: observed(altered) }));
    }
    deps.omitted.pop();
    assert.throws(check);
  }
});

test('A30 keeps native platform and reviewed archive identities binding during transitive drift', () => {
  const platforms = ['linux-x64', 'linux-arm64', 'win32-x64'];
  for (const platform of platforms) {
    const deps = installation(platform, changeMinimatch);
    for (const other of platforms.filter(p => p !== platform))
      assert.throws(() => reviewConsumer(deps, other, { platform: other, packages: observed(deps) }), /optional platform packages/);
    for (const field of ['version', 'license']) {
      const changed = installation(platform, rows => {
        changeMinimatch(rows);
        rows.find(r => r.path === 'node_modules/@borewit/text-codec')[field] += '-changed';
      });
      assert.throws(() => reviewConsumer(changed, platform, { platform, packages: observed(changed) }), /Inconsistent metadata/);
    }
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
  const deps = installation('win32-x64', changeMinimatch), files = observed(deps);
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
project = json.loads(Path('package-lock.json').read_bytes())
notices = json.loads(Path('docs/evidence/v01-npm-notices.json').read_bytes())['packages']
for i in range(int(sys.argv[2])):
    try:
        review(Path(sys.argv[1]) / f'{i}.json', project, notices, None)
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
  const packages = {}, catalog = { differences: [], manifests: {} };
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
  catalog.manifests = { [moved]: {} };
  catalog.differences.push({ path: moved, integrity: leaf.integrity, version: leaf.version, license: leaf.license });
  leaf.os = ['linux'];
  save();
  assert.throws(check, new RegExp(path + ' os'));
  catalog.manifests = { [moved]: { os: ['linux'] } };
  check();
  // The catalogue and disk agree, but neither can replace the source
  // declaration for the same bytes under another path.
  packages[path] = { ...leaf, os: ['win32'] };
  assert.throws(check, /leaf os/);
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

test('A30 compares repeated archive notices on disk before issuing the installation report', t => {
  const { check, dir, path, leaf, lock } = installedFixture(t);
  const copy = 'node_modules/@scope/leaf';
  lock.packages[copy] = { ...leaf };
  mkdirSync(join(dir, copy, 'doc'), { recursive: true });
  writeFileSync(join(dir, copy, 'package.json'), JSON.stringify(leaf));
  const file = join(dir, copy, 'doc/LICENSE.md');
  assert.throws(check, /Installed notices/);
  writeFileSync(file, 'different');
  assert.throws(check, /Installed notices/);
  writeFileSync(file, 'abc');
  const { packages } = check().consumerNotices;
  assert.deepEqual(packages[copy], packages[path]);
  lock.packages[copy].optionalDependencies = { other: '*' };
  writeFileSync(join(dir, copy, 'package.json'), JSON.stringify(lock.packages[copy]));
  assert.throws(check, /leaf optionalDependencies/);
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

test('A30 compares installed notices and native presence before reporting a verified inventory', t => {
  const root = mkdtempSync(join(tmpdir(), 'collector-reviewed-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = 'node_modules/ansi-regex';
  const project = { name: 'fixture', version: '1.0.0', license: 'MIT', private: true,
    dependencies: { 'ansi-regex': lock.packages[owner].version }, devDependencies: {} };
  const pins = { '': project, [owner]: lock.packages[owner] };
  const inspect = () => {
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3,
      name: project.name, version: project.version, packages: pins }));
    return JSON.parse(execFileSync(process.execPath, [join(process.cwd(), 'scripts/verify-dependencies.mjs')],
      { cwd: root, stdio: 'pipe' }));
  };
  writeFileSync(join(root, 'package.json'), JSON.stringify(project));
  copyFileSync('browsers.lock.json', join(root, 'browsers.lock.json'));
  mkdirSync(join(root, owner), { recursive: true });
  for (const name of ['package.json', 'license']) copyFileSync(join(owner, name), join(root, owner, name));
  const before = inspect();
  assert.equal(before.status, 'INVENTORY_VERIFIED');
  writeFileSync(join(root, owner, 'license'), 'changed');
  assert.throws(inspect, /Installed notices/);
  copyFileSync(join(owner, 'license'), join(root, owner, 'license'));
  assert.deepEqual(inspect(), before);
  const binary = process.platform === 'win32' ? 'node_modules/impit-win32-x64-msvc' :
    'node_modules/impit-linux-' + process.arch + '-gnu';
  pins[binary] = lock.packages[binary];
  assert.throws(inspect, /platform packages/);
});

test('Dependency evidence rejects conflicting package fields and non-integer source counts', t => {
  const data = JSON.parse(execFileSync(process.execPath, ['scripts/verify-dependencies.mjs']));
  checkInventory(data);
  for (const change of [
    r => r.status = 'FAIL', r => r.version += '-other',
    r => r.success = false, r => r.failed = 1, r => r.approved = true,
    r => r.packages[0].success = false, r => r.packages[0].redistribution_clearance = 'APPROVED',
    r => r.packages[0].integrity = 'conflicting', r => delete r.packages[0].installed,
  ]) {
    const copy = structuredClone(data);
    change(copy);
    assert.throws(() => checkInventory(copy));
  }

  const dir = mkdtempSync(join(tmpdir(), 'report-inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inventory = verify(dir).inventory;
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify({ version: data.version }));
  for (const field of ['dependency_count', 'installed', 'MIT']) {
    const value = field === 'MIT' ? data.declarations.MIT : data[field];
    const input = JSON.stringify(data);
    for (const suffix of ['.0', 'e0']) {
      const bytes = input.replace('"' + field + '":' + value, '$&' + suffix);
      assert.notEqual(bytes, input);
      assert.deepEqual(JSON.parse(bytes), data);
      writeFileSync(join(dir, 'dependencies.json'), bytes);
      assert.throws(() => inventory({ sha256: sha(bytes) }), /Expected integer count/);
    }
  }
});

test('Partial dependency checks independently bind both notice catalogues to reviewed bytes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-catalogues-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = JSON.parse(execFileSync(process.execPath, ['scripts/verify-dependencies.mjs']));
  const source = 'docs/evidence/v01-npm-notices.json';
  const consumer = 'docs/evidence/v01-consumer-notices.json';
  mkdirSync(join(dir, 'docs/evidence'), { recursive: true });
  for (const path of ['package.json', 'package-lock.json', 'browsers.lock.json', source, consumer])
    copyFileSync(path, join(dir, path));
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    checkInventory(data);
    const catalog = JSON.parse(readFileSync(source));
    const row = data.packages.find(p => p.notices.length);
    row.notices[0].sha256 = catalog.packages[row.path][0].sha256 = 'a'.repeat(64);
    writeFileSync(source, JSON.stringify(catalog));
    assert.throws(() => checkInventory(data), /Review the original archives/);
    copyFileSync(join(cwd, source), source);
    const deps = installation('linux-x64', changeMinimatch);
    const check = () => reviewConsumer(deps, 'linux-x64', { platform: 'linux-x64', packages: observed(deps) });
    assert.equal(check().status, 'BLOCKED');
    writeFileSync(consumer, readFileSync(consumer, 'utf8') + '\n');
    assert.throws(() => check(), /Review the original archives/);
  } finally {
    process.chdir(cwd);
  }
});
