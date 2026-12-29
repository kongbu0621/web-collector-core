import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkRequiredChildren, json, verifyTree } from '../../scripts/dependency-inventory.mjs';
import { appliesTo, installedConsumerReport } from '../../scripts/consumer-resolution.mjs';
import { installation } from './consumer-fixture.mjs';
import { checkResolution, reviewConsumer } from './report.mjs';

test('archive review validates the observed installation before writing portable notices', () => {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-IB', '.github/ci/test-consumer-archives.py']);
});

test('A30 resolves peers beside or above the importer and checks the nearest version', () => {
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const review = change => {
      const deps = installation(platform, change);
      const packages = json('docs/evidence/v01-npm-notices.json').packages;
      const catalog = json('docs/evidence/v01-consumer-notices.json');
      const known = new Map(Object.entries(json('package-lock.json').packages)
        .map(([path, pin]) => [pin.integrity, packages[path]]));
      for (const pin of catalog.differences) known.set(pin.integrity, catalog.packages[pin.path]);
      for (const pin of deps.differences) packages[pin.path] = known.get(pin.integrity) ?? [];
      for (const path of [...deps.sourceOnly, ...deps.omitted]) delete packages[path];
      return reviewConsumer(deps, platform, { platform, packages });
    };
    const peer = 'node_modules/playwright-core';
    // Playwright's private copy is not visible to camoufox-js.
    assert.throws(() => review(rows => rows.splice(rows.findIndex(r => r.path === peer), 1)), /Missing peer/);
    for (const [owner, name, good, bad] of [
      ['camoufox-js', 'playwright-core', '1.62.9', '1.63.0'],
      ['update-browserslist-db', 'browserslist', '4.21.0', '4.20.9'],
    ]) {
      const nested = (version, local = false) => review(rows => {
        const prefix = 'node_modules/web-collector-core/';
        const importer = rows.find(r => r.path === 'node_modules/' + owner);
        rows.push({ ...importer, path: prefix + importer.path });
        if (version) rows.push({
          path: prefix + (local ? importer.path + '/' : '') + 'node_modules/' + name,
          version, license: 'MIT', integrity: 'sha512-' + Buffer.alloc(64, 37).toString('base64'), installed: true,
        });
      });
      assert.equal(nested().status, 'BLOCKED');
      assert.equal(nested(good).status, 'BLOCKED');
      assert.throws(() => nested(bad), /Dependency range/);
      assert.throws(() => nested(good, true), /Private peer/);
    }
  }
});

test('A30 permits absent optional peers but validates present peers and exclusive bounds', () => {
  const pin = { peerDependencies: { engine: '<1.63.0' }, peerDependenciesMeta: { engine: { optional: true } } };
  const check = version => checkRequiredChildren('node_modules/plugin', pin,
    () => version && { version, path: 'node_modules/engine' }, { reviewed: true });
  check();
  check('1.62.99+build.1');
  for (const v of ['1.63.0', '2.0.0', '1.62.0-rc.1', '01.0.0']) assert.throws(() => check(v), /Dependency range/);
  pin.peerDependenciesMeta.engine.optional = false;
  assert.throws(() => check(), /Missing peer/);
});

test('A30 checks the nearest installed optional dependency and respects optional overrides', () => {
  const pin = { dependencies: { extra: '2.0.0' }, optionalDependencies: { extra: '^1.0.0' } };
  const check = version => checkRequiredChildren('parent', pin, () => version && { version }, { reviewed: true });
  check();
  check('1.1.0');
  assert.throws(() => check('2.0.0'), /Dependency range/);
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const child = 'node_modules/@crawlee/impit-client';
    const nested = 'node_modules/@crawlee/basic/' + child;
    const inspect = edit => checkResolution(installation(platform, rows => {
      edit(rows, rows.find(row => row.path === child));
    }), platform);
    assert.equal(inspect((rows, row) => rows.splice(rows.indexOf(row), 1)), 12);
    assert.equal(inspect((rows, row) => rows.push({ ...row, path: nested })), 12);
    assert.throws(() => inspect((rows, row) => rows.push({
      ...row, path: nested, version: '4.0.1', integrity: 'sha512-' + Buffer.alloc(64, 38).toString('base64'),
    })), /Exact dependency @crawlee\/impit-client of node_modules\/@crawlee\/basic/);
  }
});

test('A30 matches npm platform exclusions, standalone any and unavailable libc', () => {
  for (const os of [null, [], [''], [null], 'linux']) {
    assert.throws(() => appliesTo({ os }, 'linux-x64'), /Invalid platform selector/);
  }
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const [os, cpu] = platform.split('-');
    assert.ok(appliesTo({ os: ['!darwin'], cpu: ['any'] }, platform));
    assert.ok(appliesTo({ os: ['any'], cpu: ['!ia32', cpu] }, platform));
    assert.ok(!appliesTo({ os: [os, '!' + os] }, platform));
    assert.ok(!appliesTo({ cpu: ['!' + cpu, cpu] }, platform));
    assert.ok(!appliesTo({ os: ['any', 'darwin'] }, platform));
    for (const libc of [['!musl'], ['any'], ['glibc', '!musl']]) {
      assert.equal(appliesTo({ libc }, platform), os === 'linux');
    }
    assert.ok(!appliesTo({ libc: ['!glibc'] }, platform));
  }
});

test('A30 verifies the project manifest and its own lock entry against the checkout', t => {
  const dir = mkdtempSync(join(tmpdir(), 'collector-project-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { name: 'sample', version: '1.0.0', license: 'MIT', dependencies: {}, devDependencies: {} };
  const path = 'node_modules/sample';
  mkdirSync(join(dir, path), { recursive: true });
  const bytes = Buffer.from('sample');
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const inspect = (local, pin) => {
    writeFileSync(join(dir, path, 'package.json'), JSON.stringify({ ...project, ...local }));
    const packages = { [path]: { ...project, ...pin, integrity } };
    return verifyTree(dir, { lockfileVersion: 3, packages }, project, bytes);
  };
  assert.deepEqual(inspect({ peerDependencies: {} }, {}), []);
  for (const [key, value] of Object.entries({
    optionalDependencies: { extra: '1.0.0' }, peerDependencies: { missing: '*' },
    peerDependenciesMeta: { missing: { optional: true } }, os: ['darwin'], cpu: ['x64'], libc: ['musl'],
  })) {
    const edit = { [key]: value };
    for (const [local, pin] of [[edit, {}], [{}, edit], [edit, edit]]) {
      assert.throws(() => inspect(local, pin), new RegExp(path + ' ' + key));
    }
  }
  const orphan = 'node_modules/absent/node_modules/optional';
  const optional = { version: '1.0.0', license: 'MIT', integrity, optional: true, resolved: 'https://example.org/optional.tgz' };
  const source = { name: project.name, version: project.version, lockfileVersion: 3, packages: { '': project, [orphan]: optional } };
  const empty = mkdtempSync(join(tmpdir(), 'collector-source-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.throws(() => verifyTree(empty, source, project), /Missing locked parent/);
});

test('A30 requires a locked parent even for omitted packages at every depth', () => {
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const check = parent => checkResolution(installation(platform, rows => {
      const omitted = rows.find(row => row.path === 'node_modules/fsevents');
      const child = { ...omitted, path: parent + '/' + omitted.path };
      rows.push(child);
    }), platform);
    // A parent may itself be omitted, or be the project excluded from the inventory.
    for (const parent of ['node_modules/fsevents', 'node_modules/@crawlee/basic', 'node_modules/web-collector-core']) {
      assert.equal(check(parent), 12);
      assert.throws(() => check(parent + '/node_modules/@scope/missing'), /Missing consumer parent/);
    }
    assert.throws(() => check('node_modules/missing'), /Missing consumer parent/);
  }
});

test('native installs and replay agree on consumer platform and required imports', () => {
  const source = json('package-lock.json');
  const catalog = json('docs/evidence/v01-consumer-notices.json');
  function replay(deps, platform) {
    const files=json('docs/evidence/v01-npm-notices.json').packages;
    for(const row of deps.differences)files[row.path]=catalog.packages[row.path];
    for(const path of [...deps.sourceOnly,...deps.omitted])delete files[path];
    return reviewConsumer(deps,platform,{platform,packages:files});
  }
  const packages = { ...source.packages };
  for (const pin of catalog.differences) packages[pin.path] = { ...pin, ...catalog.manifests[pin.path] };
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    let inventory;
    const deps = installation(platform, rows => { inventory = rows; });
    const inspect = (rows, target) => installedConsumerReport(rows, source, packages, target);
    assert.deepEqual(inspect(inventory, platform), deps);
    assert.equal(replay(deps, platform).status, 'PASS');
    const other = platform === 'win32-x64' ? 'linux-x64' : 'win32-x64';
    assert.throws(() => inspect(inventory, other), /platform packages/);
    assert.throws(() => replay(deps, other), /platform packages/);
    assert.throws(() => inspect(inventory), /Unsupported consumer platform/);
    // Simulate the same edit in the installed manifest and its own lock.
    for (const [path, key, changed] of [
      ['node_modules/impit-linux-arm64-gnu', 'cpu', ['x64']],
      ['node_modules/impit', 'optionalDependencies', {}],
      ['node_modules/minimatch', 'dependencies', {}],
      ['node_modules/camoufox-js', 'peerDependencies', {}],
      ['node_modules/update-browserslist-db', 'peerDependenciesMeta', { browserslist: { optional: true } }],
      ['node_modules/camoufox-js', 'peerDependenciesMeta', null],
      ['node_modules/minimatch', 'peerDependencies', null],
    ]) {
      const altered = { ...packages, [path]: { ...packages[path], [key]: changed } };
      assert.throws(() => installedConsumerReport(inventory, source, altered, platform), new RegExp(path + ' ' + key));
    }
    for (const [name, error] of [
      ['playwright', /direct dependency/], ['@isaacs/nonrecursive-glob-match', /Missing dependency/],
      ['minimatch', /Missing dependency/],
    ]) {
      const invalid = installation(platform, rows => {
        const index = rows.findIndex(row => row.path === 'node_modules/' + name);
        assert.ok(index >= 0);
        rows.splice(index, 1);
        inventory = rows;
      });
      assert.throws(() => inspect(inventory, platform), error);
      assert.throws(() => replay(invalid, platform), error);
    }
  }
});

test('installed package platform selectors must agree with the consumer lock', t => {
  const root = mkdtempSync(join(tmpdir(), 'collector-selectors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = 'node_modules/native';
  mkdirSync(join(root, path), { recursive: true });
  const project = { name: 'sample', version: '1.0.0', license: 'MIT', dependencies: { native: '1.0.0' }, devDependencies: {} };
  const pin = { name: 'native', version: '1.0.0', license: 'MIT', os: ['linux'], cpu: ['x64'], libc: ['glibc'],
    resolved: 'https://registry.npmjs.org/native/-/native-1.0.0.tgz', integrity: 'sha512-' + Buffer.alloc(64).toString('base64') };
  const lock = { lockfileVersion: 3, name: project.name, version: project.version, packages: { '': project, [path]: pin } };
  const inspect = local => {
    writeFileSync(join(root, path, 'package.json'), JSON.stringify(local));
    return verifyTree(root, lock, project);
  };
  assert.equal(inspect(pin).length, 1);
  for (const key of ['os', 'cpu', 'libc']) {
    for (const changed of [undefined, ['other']]) assert.throws(() => inspect({ ...pin, [key]: changed }), new RegExp(path + ' ' + key));
  }
});
