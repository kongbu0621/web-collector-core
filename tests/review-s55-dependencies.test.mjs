import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const verifier = fileURLToPath(new URL('../scripts/verify-dependencies.mjs', import.meta.url));
const browserLock = await readFile(new URL('../browsers.lock.json', import.meta.url), 'utf8');
const direct = 'node_modules/@scope/direct';
const nested = direct + '/node_modules/leaf';
const optional = 'node_modules/optional';
const absent = 'node_modules/other-platform';
const integrity = 'sha512-' + Buffer.alloc(64, 3).toString('base64');
const identity = { version: '1.0.0', license: 'MIT' };

async function fixture(t, change = () => {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'collector-inventory-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const pkg = { ...identity, name: 'fixture', private: true, dependencies: { '@scope/direct': '1.0.0' }, devDependencies: {} };
  const packages = { '': structuredClone(pkg) };
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, packages };
  const local = {};
  for (const path of [direct, nested, optional, absent]) {
    packages[path] = { ...identity, integrity, resolved: 'https://example.org/package.tgz' };
    if (path === optional || path === absent) packages[path].optional = true;
    if (path !== absent) local[path] = { ...identity, name: path.split('node_modules/').at(-1) };
  }
  packages[direct].dependencies = local[direct].dependencies = { leaf: '^1.0.0' };
  const browsers = JSON.parse(browserLock);
  change({ pkg, lock, packages, local, browsers });
  const write = (name, value) => writeFile(join(cwd, name), JSON.stringify(value));
  await write('package.json', pkg);
  await write('package-lock.json', lock);
  await write('browsers.lock.json', browsers);
  for (const [path, manifest] of Object.entries(local)) {
    await mkdir(join(cwd, path), { recursive: true });
    if (manifest) await write(path + '/package.json', manifest);
  }
  return cwd;
}

test('offline inventory handles scoped, nested and optional packages on different platforms', async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, nested, 'LICENSE.md'), 'notice');
  const result = JSON.parse((await run(process.execPath, [verifier], { cwd })).stdout);
  assert.equal(result.status, 'INVENTORY_VERIFIED');
  assert.equal(result.redistribution_clearance, 'NOT_ASSESSED');
  assert.equal(result.dependency_count, 4);
  assert.equal(result.installed, 3);
  assert.equal(result.packages.find(p => p.path === absent).installed, false);
  assert.equal(result.packages.find(p => p.path === nested).notices[0].name, 'LICENSE.md');
  assert.equal(result.external_browser_artifacts.length, 3);
});

for (const [label, change] of [
  ['wrong lock name', ({ lock }) => lock.name = 'other'],
  ['wrong lock root', ({ packages }) => packages[''].name = 'other'],
  ['conflicting package name in the pin', ({ packages }) => packages[direct].name = 'other'],
  ['wrong direct package', ({ local }) => local[direct].name = 'direct'],
  ['wrong nested package', ({ local }) => local[nested].name = 'other'],
  ['wrong installed optional package', ({ local }) => local[optional].name = 'other'],
  ['missing license', ({ local }) => delete local[direct].license],
  ['empty license', ({ local }) => local[nested].license = ''],
  ['optional directory without manifest', ({ local }) => local[optional] = null],
  ['unlisted nested installation', ({ packages }) => delete packages[nested]],
  ['dependency removed only from the lock', ({ packages }) => delete packages[direct].dependencies],
  ['missing nested installation and pin', ({ packages, local }) => { delete packages[nested]; delete local[nested]; }],
  ['optional flag with wrong type', ({ packages }) => packages[absent].optional = 'false'],
  ['truncated SHA-512', ({ packages }) => packages[absent].integrity = 'sha512-AQ=='],
  ['invalid base64', ({ packages }) => packages[nested].integrity = integrity.replace('A', '!')],
  ['noncanonical base64', ({ packages }) => packages[nested].integrity = integrity.slice(0, -3) + 'x=='],
  ['unsupported browser lock schema', ({ browsers }) => browsers.schema_version = '2'],
  ['wrong browser platform', ({ browsers }) => browsers.platform = 'other'],
  ['missing browser builds', ({ browsers }) => browsers.builds = {}],
  ['missing full Chromium', ({ browsers }) => delete browsers.builds['chromium-full']],
  ['missing browser version', ({ browsers }) => delete browsers.builds.camoufox.version],
  ['invalid browser archive hash', ({ browsers }) => browsers.builds['chromium-headless'].archive_sha256 = '00'],
  ['missing browser executable pin', ({ browsers }) => browsers.builds.camoufox.files = {}],
  ['bad browser file hash', ({ browsers }) => browsers.builds.camoufox.files['camoufox-bin'] = 'zz'],
  ['non-HTTPS browser URL', ({ browsers }) => browsers.builds.camoufox.url = 'http://example.org/'],
  ['wrong installed version', ({ local }) => local[nested].version = '1.0.1'],
  ['missing required package', ({ local }) => delete local[nested]],
  ['different installed license', ({ local }) => local[nested].license = 'ISC'],
]) {
  test('offline inventory rejects ' + label, async t => {
    const cwd = await fixture(t, change);
    await assert.rejects(run(process.execPath, [verifier], { cwd }), error =>
      error.code === 1 && error.stdout === '' && /AssertionError|ENOENT/.test(error.stderr));
  });
}

test('fresh consumer binds the archive and exact direct versions, including a nearer nested copy', async t => {
  const { json, verifyTree } = await import('../scripts/dependency-inventory.mjs');
  const cwd = await fixture(t);
  const pkg = json(join(cwd, 'package.json'));
  const lock = json(join(cwd, 'package-lock.json'));
  const root = 'node_modules/fixture';
  const bytes = Buffer.from('package bytes');
  lock.packages[root] = { ...identity, dependencies: pkg.dependencies,
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
  lock.packages[''] = { dependencies: { fixture: 'file:fixture.tgz' } };
  await mkdir(join(cwd, root));
  const write = (path, value) => writeFile(join(cwd, path, 'package.json'), JSON.stringify(value));
  await write(root, pkg);
  const verify = () => verifyTree(cwd, lock, pkg, bytes);
  assert.equal(verify().length, 4);
  assert.throws(() => verifyTree(cwd, lock, pkg, Buffer.from('other bytes')), /node_modules\/fixture/);
  await write(root, { ...pkg, dependencies: {} });
  assert.throws(verify, /dependencies/);
  await write(root, pkg);
  const nearer = root + '/' + direct;
  await mkdir(join(cwd, nearer), { recursive: true });
  lock.packages[nearer] = { ...identity, version: '1.0.1', integrity, resolved: 'https://example.org/direct.tgz' };
  await write(nearer, { ...identity, name: '@scope/direct', version: '1.0.1' });
  assert.throws(verify, /fixture\/node_modules\/@scope\/direct/);
});

test('consumer evidence reports independent resolutions, omissions and same-version integrity changes', async t => {
  const { json, verifyTree, consumerReport } = await import('../scripts/dependency-inventory.mjs');
  const cwd = await fixture(t);
  const lock = json(join(cwd, 'package-lock.json'));
  const inventory = verifyTree(cwd, lock, json(join(cwd, 'package.json')));
  const source = structuredClone(lock);
  source.packages[nested].version = '0.9.0';
  source.packages[optional].integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
  source.packages['node_modules/dev'] = source.packages[absent];
  delete source.packages[absent];
  const report = consumerReport(inventory, source);
  assert.deepEqual(report, consumerReport(inventory.toReversed(), source));
  assert.deepEqual(report.sourceOnly, ['node_modules/dev']);
  assert.deepEqual(report.omitted, [absent]);
  assert.deepEqual(report.differences.map(d => [d.path, d.sourceVersion, d.version]), [
    [nested, '0.9.0', '1.0.0'], [optional, '1.0.0', '1.0.0'], [absent, null, '1.0.0'],
  ]);
  assert.equal(report.differences[1].integrity, integrity);
  assert.notEqual(report.sha256, consumerReport(inventory.map(row => ({ ...row, installed: true })), source).sha256);
});
