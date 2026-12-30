import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkManifest, checkRequiredChildren, consumerReport, json, verifyTree } from '../../scripts/dependency-inventory.mjs';
import { checkConsumerNoticeIndex } from '../../scripts/dependency-notices.mjs';
import { appliesTo, checkPortableResolution, consumerPins, consumerPlatforms, installedConsumerReport, platformOmissions,
  resolutionContext } from '../../scripts/consumer-resolution.mjs';
import { changeMinimatch, installation } from './consumer-fixture.mjs';
import { checkResolution, reviewConsumer } from './report.mjs';
import { checkoutCandidate } from './candidate.mjs';

test('archive review validates the observed installation before writing portable notices', () => {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-IB', '.github/ci/test-consumer-archives.py']);
});

function reviewedPackages() {
  const source = json('package-lock.json');
  const catalog = json('docs/evidence/v01-consumer-notices.json');
  const packages = { ...source.packages };
  for (const pin of catalog.differences) packages[pin.path] = { ...pin, ...catalog.manifests[pin.path] };
  return { source, catalog, packages };
}

test('A30 preserves scoped names containing node_modules in live and relocated packages', () => {
  const { source, packages } = reviewedPackages();
  const parent = 'node_modules/@sample/node_modules';
  const leaf = 'node_modules/@appnode_modules/leaf';
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    let inventory;
    const deps = installation(platform, rows => {
      for (const [path, byte] of [[parent, 1], [leaf, 2], [parent + '/' + leaf, 2],
        ['node_modules/@demo/_leaf', 4], ['node_modules/@demo/-leaf', 5]]) {
        const pin = { version: '1.0.0', license: 'MIT', integrity: 'sha512-' + Buffer.alloc(64, byte).toString('base64') };
        packages[path] = pin;
        rows.push({ path, ...pin, installed: true });
      }
      inventory = rows;
    });
    assert.deepEqual(installedConsumerReport(inventory, source, packages, platform), deps);
    assert.equal(checkResolution(deps, platform), 12);
    for (const bad of ['@sample', '@sample/', '@sample/a/b', 'x//y', 'x/node_modules/',
      'node_modules', 'NODE_MODULES', 'favicon.ico', 'minimatch/node_modules/node_modules',
      '-leaf', '_leaf', 'minimatch/node_modules/_leaf']) {
      const invalid = installation(platform, rows => {
        // Use unreviewed bytes so the archive identity check cannot mask a path error.
        rows.push({ path: 'node_modules/' + bad, version: '1.0.0', license: 'MIT',
          integrity: 'sha512-' + Buffer.alloc(64, 3).toString('base64'), installed: true });
      });
      assert.throws(() => checkResolution(invalid, platform),
        error => error.code === 'ERR_ASSERTION' && error.message.split('\n')[0] === 'node_modules/' + bad, bad);
    }
  }
});

test('A30 hashes canonical consumer rows and rejects ambiguous inventories', () => {
  const { source, packages } = reviewedPackages();
  assert.throws(() => consumerReport('', source), /Invalid consumer inventory/);
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    let inventory;
    const deps = installation(platform, rows => { inventory = rows; });
    const reordered = inventory.toReversed().map(row => Object.fromEntries(Object.entries(row).reverse()));
    assert.deepEqual(consumerReport(reordered, source), deps);
    assert.deepEqual(installedConsumerReport(reordered, source, packages, platform), deps);
    const [first, ...rest] = inventory;
    assert.throws(() => consumerReport([...inventory, first], source), /Duplicate consumer path/);
    for (const row of [{ ...first, extra: 1 }, { ...first, installed: 1 }, { ...first, installed: undefined }]) {
      assert.throws(() => consumerReport([row, ...rest], source), /Invalid consumer row/);
    }
  }
});

test('A30 requires the same canonical delta in portable catalogues and installation receipts', () => {
  const { source, catalog } = reviewedPackages();
  const context = resolutionContext(source, catalog);
  const receipt = installation('linux-x64');
  const path = 'node_modules/impit';
  const { version, license, integrity } = source.packages[path];
  const unchanged = { path, sourceVersion: version, version, license, integrity };
  for (const edit of [
    c => c.sourceOnly.push('node_modules/absent'), c => c.sourceOnly.push(c.sourceOnly[0]),
    c => c.sourceOnly.unshift(c.differences[0].path), c => { c.sourceOnly = c.sourceOnly[0]; },
    c => { delete c.differences[0].sourceVersion; }, c => { c.differences[0].sourceVersion = null; },
    c => { c.differences[0].extra = true; }, c => c.differences.reverse(),
    c => c.differences.push(c.differences[0]), c => c.differences.push(unchanged),
  ]) {
    const edited = structuredClone(catalog);
    edit(edited);
    assert.throws(() => checkPortableResolution(edited, context), /consumer delta/, String(edit));
    assert.throws(() => consumerPins(edited, source), /consumer delta/, String(edit));
    const { sourceOnly, differences } = edited;
    assert.throws(() => checkResolution({ ...receipt, sourceOnly, differences }, 'linux-x64', context),
      /consumer delta/, String(edit));
  }
  // A new archive can be reported for review but has no portable manifest yet.
  const drift = installation('linux-x64', changeMinimatch);
  assert.equal(checkResolution(drift, 'linux-x64', context), 12);
  assert.throws(() => checkPortableResolution(drift, context), /Missing reviewed archive/);
});

test('A30 keeps platform-specific receipt fields out of the shared notice index', () => {
  const { catalog } = reviewedPackages();
  const empty = { ...catalog, sourceOnly: [], differences: [], packages: {}, manifests: {} };
  checkConsumerNoticeIndex(catalog);
  checkConsumerNoticeIndex(empty);
  for (const extra of [{ omitted: [] }, { installed: 0 }, { packages: [] }, { manifests: [] }])
    assert.throws(() => checkConsumerNoticeIndex({ ...empty, ...extra }));
  const path = 'node_modules/minimatch';
  const { dependencies } = catalog.manifests[path];
  assert.ok(dependencies);
  for (const fields of [null, [], { dependences: dependencies }, { dependencies, installed: true },
    { dependencies: { child: null } }, { cpu: 'arm64' }]) {
    catalog.manifests[path] = fields;
    assert.throws(() => checkConsumerNoticeIndex(catalog), /minimatch/);
  }
});

test('A30 checks portable catalogues for missing and relocated binaries on every target', () => {
  const { source, catalog } = reviewedPackages();
  const context = resolutionContext(source, catalog);
  checkPortableResolution(catalog, context);
  for (const loader of ['impit', '@crawlee/fs-storage-native']) {
    const parent = 'node_modules/' + loader;
    for (const name of Object.keys(source.packages[parent].optionalDependencies)) {
      const path = 'node_modules/' + name;
      const pin = source.packages[path];
      // An incompatible host cannot detect the removal from its installed files.
      const host = consumerPlatforms.find(platform => !appliesTo(pin, platform));
      const missing = installation(host, rows => {
        const index = rows.findIndex(r => r.path === path);
        assert.equal(rows[index].installed, false);
        rows.splice(index, 1);
      });
      assert.equal(checkResolution(missing, host, context), 12);
      if (consumerPlatforms.some(platform => appliesTo(pin, platform))) {
        assert.throws(() => checkPortableResolution(missing, context), /native dependency/);
        const relocated = installation(host, rows => {
          rows.find(r => r.path === path).path = parent + '/' + path;
        });
        checkPortableResolution(relocated, context);
      } else {
        checkPortableResolution(missing, context);
      }
    }
  }
});

function pin(version, byte, fields = {}) {
  return { version, license: 'MIT', integrity: 'sha512-' + Buffer.alloc(64, byte).toString('base64'), ...fields };
}

test('A30 binds every copy of an archive before filtering source paths or projecting platforms', () => {
  const top = 'node_modules/leaf', nested = 'node_modules/host/' + top;
  const original = pin('1.0.0', 1, { optionalDependencies: { addon: '*' } });
  // npm can drop the overridden entry. Install flags belong to the path.
  const equivalent = { ...original, name: 'leaf', optional: true, dev: true,
    dependencies: { addon: '1.0.0' }, peerDependencies: {} };
  function index(entries, count) {
    const source = { packages: { '': {}, ...Object.fromEntries(entries.slice(0, count)) } };
    const delta = entries.slice(count);
    const differences = delta.map(([path, { version, license, integrity }]) => ({ path, version, license, integrity }));
    const manifests = Object.fromEntries(delta);
    return resolutionContext(source, { differences, manifests, sourceOnly: entries.slice(0, count).map(([path]) => path) });
  }
  for (const count of [0, 1, 2]) {
    for (const reverse of [false, true]) {
      const check = change => {
        const entries = [[top, original], [nested, { ...equivalent, ...change }]];
        return index(reverse ? entries.reverse() : entries, count);
      };
      assert.equal(check({}).known.size, 1);
      for (const [key, value] of Object.entries({
        os: ['darwin'], cpu: ['ia32'], libc: ['musl'], dependencies: { other: '*' },
        optionalDependencies: {}, peerDependencies: { addon: '*' }, peerDependenciesMeta: { addon: { optional: true } },
      })) assert.throws(() => check({ [key]: value }), new RegExp('leaf ' + key));
      for (const change of [{ name: 'other' }, { version: '2.0.0' }, { license: 'ISC' }])
        assert.throws(() => check(change), /Inconsistent metadata/);
    }
  }
});

test('A30 validates the identity of source-only archives and explicit catalogue metadata', () => {
  const path = 'node_modules/leaf', leaf = pin('1.0.0', 1);
  for (const integrity of ['sha512-invalid', leaf.integrity.slice(0, -3) + 'B==']) {
    const source = { packages: { '': {}, [path]: { ...leaf, integrity } } };
    assert.throws(() => resolutionContext(source, { differences: [], manifests: {}, sourceOnly: [path] }), /leaf/);
  }
  const check = fields => resolutionContext({ packages: { '': {} } },
    { differences: [{ path, ...leaf }], manifests: { [path]: fields } });
  for (const fields of [{}, { name: 'leaf', ...leaf }]) assert.equal(check(fields).known.size, 1);
  for (const change of [{ name: 'other' }, { version: '2.0.0' }, { license: 'ISC' }, { integrity: pin('1.0.0', 2).integrity }])
    assert.throws(() => check(change), /Inconsistent metadata/);
});

test('A30 compares the live lock identity with the receipt even for omitted copies', () => {
  const path = 'node_modules/leaf';
  const leaf = pin('1.0.0', 1);
  const source = { name: 'app', packages: { '': {}, [path]: { ...leaf, os: ['darwin'], optional: true } } };
  const rows = [{ path, ...leaf, installed: false }];
  const live = change => installedConsumerReport(rows, source, { [path]: { ...source.packages[path], ...change } },
    'linux-x64', { differences: [], manifests: {} });
  assert.deepEqual(live({ name: 'leaf' }).omitted, [path]);
  for (const change of [{ name: 'other' }, { license: 'ISC' }, { version: '2.0.0' }])
    assert.throws(() => live(change), /Inconsistent metadata/);
});

function checkLoaderTree(source, packages, platform, error) {
  const rows = Object.entries(packages).map(([path, entry]) => ({
    path, version: entry.version, license: entry.license, integrity: entry.integrity,
    installed: appliesTo(entry, platform),
  }));
  const deps = consumerReport(rows, source);
  const manifests = Object.fromEntries(deps.differences.map(d => [d.path, packages[d.path]]));
  const context = resolutionContext(source, { differences: deps.differences, manifests });
  const checks = [
    () => installedConsumerReport(rows, source, packages, platform, { differences: [], manifests: {} }),
    () => checkResolution(deps, platform, context),
    () => checkPortableResolution(deps, context),
  ];
  for (const verify of checks) {
    if (error) assert.throws(verify, error);
    else assert.doesNotThrow(verify);
  }
}

test('A30 still requires the native binary when a transitive loader changes version', () => {
  const parent = 'node_modules/parent', loader = 'node_modules/loader', binary = 'node_modules/binary';
  const old = pin('1.0.0', 3, { os: ['linux'], cpu: ['arm64'] });
  const arm = pin('1.1.0', 4, { os: ['linux'], cpu: ['arm64'] });
  const nested = parent + '/' + loader;
  for (const [previous, child, path] of [[loader, binary, loader], [loader, binary, nested],
    [loader, loader + '/' + binary, loader], [nested, nested + '/' + binary, loader]]) {
    const source = { name: 'app', packages: {
      '': { dependencies: { parent: '1.0.0' } },
      [parent]: pin('1.0.0', 1, { dependencies: { loader: '^1.0.0' } }),
      [previous]: pin('1.0.0', 2, { optionalDependencies: { binary: '1.0.0' } }),
      [child]: old,
    } };
    const check = (spec, binaries, error) => {
      const next = pin('1.1.0', 5, { optionalDependencies: spec ? { binary: spec } : {} });
      const packages = { [parent]: source.packages[parent], [path]: next, ...binaries };
      checkLoaderTree(source, packages, 'linux-arm64', error);
    };
    for (const spec of ['1.1.0', '^1.1.0']) {
      check(spec, { [binary]: arm });
      check(spec, { [path + '/' + binary]: arm });
      check(spec, {}, /native dependency/);
      check(spec, { [binary]: { ...arm, cpu: ['ia32'] } }, /native dependency/);
      check(spec, { [binary]: arm, [path + '/' + binary]: old },
        /Exact dependency|Dependency range/);
    }
    check(null, { [binary]: arm }, /native dependency/);
  }
});

test('A30 follows distinct native loaders through relocation, upgrades and cyclic shared imports', () => {
  const a = 'node_modules/a', b = 'node_modules/b', loader = 'node_modules/loader';
  const parents = {
    [a]: pin('1.0.0', 1, { dependencies: { loader: '*' } }),
    [b]: pin('1.0.0', 2, { dependencies: { loader: '*' } }),
  };
  const left = pin('1.0.0', 3, { dependencies: { a: '*' }, optionalDependencies: { arm: '1.0.0' } });
  const right = pin('2.0.0', 4, { optionalDependencies: { win: '2.0.0' } });
  const arm = pin('1.0.0', 5, { os: ['linux'], cpu: ['arm64'] });
  const win = pin('2.0.0', 6, { os: ['win32'], cpu: ['x64'] });
  const root = { dependencies: { a: '1.0.0', b: '1.0.0' } };
  // The old top-level copy has different requirements from its replacement.
  for (const first of [loader, a + '/' + loader]) {
    const second = b + '/' + loader;
    const source = { name: 'app', packages: { '': root, ...parents,
      [first]: left, [first + '/node_modules/arm']: arm,
      [second]: right, [second + '/node_modules/win']: win,
    } };
    // Both ranges also allow the same, already reviewed archive.
    checkLoaderTree(source, { ...parents, [loader]: right, 'node_modules/win': win }, 'win32-x64');
    for (const active of [right, pin('2.1.0', 7, { optionalDependencies: { win: '^2.0.0' } })]) {
      const packages = { ...parents, [a + '/' + loader]: left, [a + '/' + loader + '/node_modules/arm']: arm,
        [loader]: active, 'node_modules/win': win };
      checkLoaderTree(source, packages, 'win32-x64');
      delete packages['node_modules/win'];
      checkLoaderTree(source, packages, 'win32-x64', /native dependency: win/);
    }
  }
  // Both importers now share one upgraded loader. Its back edge must not
  // cause a loop or hide the second source branch.
  const source = { name: 'app', packages: { '': root, ...parents,
    [a + '/' + loader]: left, [a + '/' + loader + '/node_modules/arm']: arm,
    [b + '/' + loader]: right, [b + '/' + loader + '/node_modules/win']: win,
  } };
  const shared = pin('3.0.0', 8, { dependencies: { a: '*' }, optionalDependencies: { arm: '1.0.0', win: '2.0.0' } });
  const merged = { ...parents, [loader]: shared, 'node_modules/arm': arm, 'node_modules/win': win };
  checkLoaderTree(source, merged, 'linux-arm64');
  for (const [name, platform] of [['arm', 'linux-arm64'], ['win', 'win32-x64']]) {
    const missing = { ...merged };
    delete missing['node_modules/' + name];
    checkLoaderTree(source, missing, platform, /native dependency/);
  }
});

test('A30 accounts for hoisted dependencies of an incompatible optional package', () => {
  const parent = 'node_modules/host', leaf = 'node_modules/@sample/leaf', helper = 'node_modules/helper';
  const deps = { '@sample/leaf': '1.0.0' };
  const root = { optionalDependencies: { host: '1.0.0' } };
  const pins = new Map([
    [leaf, { dependencies: { helper: '*' } }],
    [helper, { dependencies: deps }],
    [parent, { os: ['darwin'], dependencies: deps }],
    ['', root],
  ]);
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    assert.deepEqual(platformOmissions(pins, platform), new Set([parent, leaf, helper]));
    // A dependency needed outside the omitted branch survives, as do its imports.
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const shared = new Map(pins).set('', { ...root, [key]: deps });
      assert.deepEqual(platformOmissions(shared, platform), new Set([parent]));
    }
    const privateCopy = parent + '/' + leaf;
    const nested = new Map(pins).set(privateCopy, {});
    assert.deepEqual(platformOmissions(nested, platform), new Set([parent, privateCopy]));
    assert.deepEqual(platformOmissions(pins, 'darwin-arm64'), new Set());

    const { source, packages } = reviewedPackages();
    const rows = [];
    installation(platform, items => rows.push(...items));
    for (const [path, fields] of pins) {
      if (!path) continue;
      const pin = { version: '1.0.0', license: 'MIT', integrity: 'sha512-' + Buffer.alloc(64, rows.length).toString('base64') };
      packages[path] = { ...pin, ...fields, optional: true };
      rows.push({ path, ...pin, installed: false });
    }
    const project = source.packages[''];
    Object.assign(project, root);
    const inspect = () => installedConsumerReport(rows, source, packages, platform);
    assert.ok(inspect().omitted.includes(leaf));
    project.optionalDependencies = { ...root.optionalDependencies, ...deps };
    assert.throws(inspect, /platform packages/);
    for (const row of rows) if (row.path === leaf || row.path === helper) row.installed = true;
    assert.ok(!inspect().omitted.includes(leaf));
  }
});

test('A30 follows required imports up to the optional boundary of an incompatible child', () => {
  const host = 'node_modules/host', leaf = 'node_modules/leaf', helper = 'node_modules/helper';
  const middle = 'node_modules/middle', required = { leaf: '*', helper: '*' };
  const pins = new Map([
    ['', { optionalDependencies: { middle: '*' } }],
    [middle, { dependencies: { host: '*' } }],
    [host, { dependencies: required }],
    [leaf, { os: ['darwin'] }],
    [helper, {}],
  ]);
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const omitted = changes => platformOmissions(new Map([...pins, ...changes]), platform);
    assert.deepEqual(omitted([]), new Set([middle, host, leaf, helper]));
    assert.deepEqual(omitted([[middle, { optionalDependencies: { host: '*' } }]]), new Set([host, leaf, helper]));
    assert.deepEqual(omitted([['', { dependencies: { helper: '*' }, optionalDependencies: { middle: '*' } }]]),
      new Set([middle, host, leaf]));
    assert.deepEqual(omitted([[host, { dependencies: required, optionalDependencies: { leaf: '*' } }]]), new Set([leaf]));
    assert.deepEqual(omitted([[host, { peerDependencies: required }]]), new Set([middle, host, leaf, helper]));
    assert.deepEqual(omitted([[host, { peerDependencies: required, peerDependenciesMeta: { leaf: { optional: true } } }]]),
      new Set([leaf]));
    assert.deepEqual(omitted([[host, { dependencies: { ...required, middle: '*' } }]]), new Set([middle, host, leaf, helper]));
  }
});

test('A30 accepts npm lock normalization only for overridden ordinary dependencies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'collector-override-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = { name: 'fixture', version: '1.0.0', license: 'MIT', optionalDependencies: { leaf: '2.0.0' } };
  const raw = { ...root, dependencies: { leaf: '1.0.0' } };
  const lock = { name: root.name, version: root.version, lockfileVersion: 3, packages: { '': root } };
  assert.deepEqual(verifyTree(dir, lock, raw), []);
  checkManifest('host', raw, root);
  assert.throws(() => checkManifest('host', raw, { dependencies: raw.dependencies }), /host optionalDependencies/);
  for (const change of [{ dependencies: { leaf: 0 } }, { dependencies: { extra: '1.0.0' } },
    { optionalDependencies: { leaf: '3.0.0' } }, { peerDependencies: { leaf: '*' } }]) {
    assert.throws(() => checkManifest('host', { ...raw, ...change }, root), /host/);
    assert.throws(() => verifyTree(dir, lock, { ...raw, ...change }), /fixture/);
  }
  const catalog = { differences: [], manifests: {} };
  const source = { ...lock, packages: { '': raw } };
  const path = 'node_modules/leaf';
  const child = { version: '2.0.0', license: 'MIT', integrity: 'sha512-' + Buffer.alloc(64, 5).toString('base64') };
  const inspect = version => installedConsumerReport(version ? [{ path, ...child, version, installed: true }] : [],
    source, version ? { [path]: { ...child, version } } : {}, 'linux-x64', catalog);
  assert.equal(inspect().installed, 0);
  assert.equal(inspect('2.0.0').installed, 1);
  assert.throws(() => inspect('1.0.0'), /Exact dependency/);
});

test('A30 candidate requires the same project declarations as the reviewed source lock', () => {
  const project = json('package.json');
  for (const edit of [{ optionalDependencies: { impit: '0.0.0' } }, { peerDependencies: { missing: '*' } },
    { peerDependenciesMeta: { impit: { optional: true } } }, { os: ['darwin'] }, { cpu: ['ia32'] },
    { libc: ['musl'] }, { devDependencies: {} }]) {
    assert.throws(() => checkoutCandidate(file => file === 'package.json' ?
      Buffer.from(JSON.stringify({ ...project, ...edit })) : readFileSync(file)));
  }
});

test('A30 checks the project platform and resolves its own optional and peer dependencies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'collector-root-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = 'node_modules/boolbase';
  const { source, packages } = reviewedPackages();
  const child = { ...source.packages[path], name: 'boolbase' };
  mkdirSync(join(dir, path), { recursive: true });
  writeFileSync(join(dir, path, 'package.json'), JSON.stringify(child));
  const checkout = fields => {
    const project = { name: 'example', version: '1.0.0', license: 'MIT', dependencies: {}, devDependencies: {}, ...fields };
    return verifyTree(dir, { name: project.name, version: project.version, lockfileVersion: 3,
      packages: { '': project, [path]: child } }, project);
  };
  const cases = [
    [{ peerDependencies: { missing: '*' } }, /Missing peer/],
    [{ optionalDependencies: { boolbase: '99.0.0' } }, /Exact dependency/],
    [{ peerDependencies: { boolbase: '^2.0.0' } }, /Dependency range/],
    [{ os: ['!' + process.platform] }, /project platform/],
  ];
  const good = { peerDependencies: { boolbase: '^1.0.0', missing: '*' },
    peerDependenciesMeta: { missing: { optional: true } }, optionalDependencies: { absent: '*' } };
  assert.equal(checkout(good).length, 1);
  for (const [fields, error] of cases) assert.throws(() => checkout(fields), error);
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    let inventory;
    const deps = installation(platform, rows => { inventory = rows; });
    const inspect = fields => {
      const project = { ...source.packages[''], ...fields };
      const lock = { ...source, packages: { ...source.packages, '': project } };
      return installedConsumerReport(inventory, lock, packages, platform);
    };
    assert.deepEqual(inspect(good), deps);
    for (const [fields, error] of cases.slice(0, 3)) assert.throws(() => inspect(fields), error);
    for (const fields of [{ os: ['darwin'] }, { cpu: ['ia32'] }, { libc: ['musl'] }]) {
      assert.throws(() => inspect(fields), /project platform/);
    }
    const nested = 'node_modules/' + source.name + '/' + path;
    packages[nested] = child;
    inventory.push({ ...inventory.find(row => row.path === path), path: nested });
    assert.throws(() => inspect(good), /Private peer/);
  }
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

test('A30 applies exact build metadata pins to live and reviewed dependencies', () => {
  for (const reviewed of [true, false]) for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const spec of ['1.0.0+build.7', '1.0.0-rc.1+linux-x64']) {
      const check = version => checkRequiredChildren('node_modules/plugin', { [group]: { child: spec } },
        () => ({ path: 'node_modules/child', version }), { reviewed });
      check(spec);
      for (const other of ['1.0.0', '1.0.0+build.8', '1.0.1']) assert.throws(() => check(other), /Exact dependency/);
    }
  }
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
    for (const bad of [null, [], [''], [null], 'linux']) {
      assert.throws(() => appliesTo({ os: ['darwin'], cpu: bad }, platform), /Invalid platform selector/);
      assert.throws(() => appliesTo({ cpu: ['ia32'], libc: bad }, platform), /Invalid platform selector/);
    }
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

test('A30 rejects malformed declarations even on omitted unreviewed packages', t => {
  const dir = mkdtempSync(join(tmpdir(), 'collector-omitted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { name: 'project', version: '1.0.0', license: 'MIT', dependencies: {}, devDependencies: {} };
  const path = 'node_modules/extra';
  const pin = { version: '1.0.0', license: 'MIT', os: ['darwin'], optional: true,
    resolved: 'https://registry.npmjs.org/extra/-/extra-1.0.0.tgz', integrity: 'sha512-' + Buffer.alloc(64, 22).toString('base64') };
  const inspect = fields => verifyTree(dir, { lockfileVersion: 3, name: project.name, version: project.version,
    packages: { '': project, [path]: { ...pin, ...fields } } }, project);
  assert.equal(inspect({ peerDependenciesMeta: { addon: { optional: false } } })[0].installed, false);
  const invalid = [
    { dependencies: null }, { optionalDependencies: [] }, { peerDependencies: { addon: 42 } },
    { dependencies: { addon: '' } }, { peerDependenciesMeta: { addon: null } },
    { peerDependenciesMeta: { addon: { optional: 'false' } } }, { cpu: null }, { libc: [] },
    { dependencies: { '': '*' } }, { optionalDependencies: { '-bad': '1.0.0' } },
    { peerDependencies: { '@scope': '*' } }, { peerDependenciesMeta: { 'a/b': { optional: true } } },
  ];
  for (const fields of invalid) assert.throws(() => inspect(fields), /node_modules\/extra/);

  const { source, packages } = reviewedPackages();
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    let inventory;
    const deps = installation(platform, rows => {
      rows.push(inspect({})[0]);
      inventory = rows;
    });
    const live = fields => installedConsumerReport(inventory, source, { ...packages, [path]: { ...pin, ...fields } }, platform);
    assert.deepEqual(live({}), deps);
    for (const fields of invalid) assert.throws(() => live(fields), /node_modules\/extra/);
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
  const { source, catalog, packages } = reviewedPackages();
  function replay(deps, platform) {
    const files=json('docs/evidence/v01-npm-notices.json').packages;
    for(const row of deps.differences)files[row.path]=catalog.packages[row.path];
    for(const path of [...deps.sourceOnly,...deps.omitted])delete files[path];
    return reviewConsumer(deps,platform,{platform,packages:files});
  }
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
