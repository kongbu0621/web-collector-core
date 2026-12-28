import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { changeMinimatch, installation } from './consumer-fixture.mjs';
import { checkInventory, reviewConsumer } from './report.mjs';
import { checkRequiredChildren, matchesReviewedRange } from '../../scripts/dependency-inventory.mjs';

test('A30 resolves reviewed consumer imports after relocation and refuses missing or hidden children', () => {
  const source = JSON.parse(readFileSync('package-lock.json')).packages;
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const review = edit => reviewConsumer(installation(platform, edit), platform);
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
      const review = action => reviewConsumer(installation(platform, rows => {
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
  const review = change => reviewConsumer(installation('linux-x64', rows => {
    changeMinimatch(rows);
    const pin = rows.find(r => r.path === 'node_modules/minimatch');
    rows.push({ ...pin, path: 'node_modules/web-collector-core/' + pin.path, ...change });
  }), 'linux-x64');
  assert.equal(review({}).status, 'BLOCKED');
  for (const change of [{ version: '0.0.0' }, { license: 'unknown' }, { path: 'node_modules/another' }])
    assert.throws(() => review(change), /Conflicting archive identity/);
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

test('Consumer review distinguishes new resolutions and checks the correct native optional tree', () => {
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const deps = installation(platform);
    const check = () => reviewConsumer(deps, platform);
    assert.equal(check().status, 'PASS');
    assert.equal(reviewConsumer(installation(platform, changeMinimatch), platform).status, 'BLOCKED');
    for (const change of [d => d.differences[0].version += '-new', d => d.differences[0].license += '-changed',
      d => d.differences[0].integrity += 'x', d => d.sourceOnly.pop(), d => d.differences.pop()]) {
      const altered = structuredClone(deps);
      change(altered);
      assert.throws(() => reviewConsumer(altered, platform));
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
      assert.throws(() => reviewConsumer(deps, other), /optional platform packages/);
    for (const field of ['version', 'license']) {
      const changed = installation(platform, rows => {
        changeMinimatch(rows);
        rows.find(r => r.path === 'node_modules/@borewit/text-codec')[field] += '-changed';
      });
      assert.throws(() => reviewConsumer(changed, platform), /Inconsistent metadata/);
    }
  }
});
