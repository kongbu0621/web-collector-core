import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkInstall, checkUninstalled, dataDigest } from '../../scripts/consumer-lifecycle.mjs';

const empty = { private: true, type: 'module' };
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const lock = packages => ({ lockfileVersion: 3, packages });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, '应用 project'), modules = join(root, 'node_modules');
  const bin = join(modules, '.bin'), scope = join(modules, '@scope');
  mkdirSync(bin, { recursive: true });
  mkdirSync(scope);
  const manifest = join(root, 'package.json'), visible = join(root, 'package-lock.json');
  const hidden = join(modules, '.package-lock.json');
  write(manifest, empty);
  write(visible, lock({}));
  write(hidden, lock({}));
  return { dir, root, modules, bin, scope, manifest, visible, hidden };
}

test('Uninstall permits empty npm scaffolding but rejects residual packages, shims and linked scopes', t => {
  const { root, modules, bin, scope, dir } = fixture(t);
  const check = () => checkUninstalled(root);
  check();
  for (const path of [join(modules, 'leaf'), join(modules, '.hidden'), join(scope, 'leaf'),
    ...['', '.cmd', '.ps1'].map(ext => join(bin, 'web-collector' + ext)), join(bin, 'other')]) {
    writeFileSync(path, '');
    assert.throws(check, /Residual consumer installation/);
    unlinkSync(path);
  }
  const target = join(dir, 'elsewhere');
  mkdirSync(target);
  const link = join(modules, '@linked');
  symlinkSync(target, link, 'junction');
  assert.throws(check, /Residual consumer installation/);
  unlinkSync(link);
  check();
});

test('Uninstall checks the complete application manifest and both dependency locks', t => {
  const { root, manifest, visible, hidden } = fixture(t);
  const check = () => checkUninstalled(root);
  for (const section of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    write(manifest, { ...empty, [section]: { leaf: '1.0.0' } });
    assert.throws(check, /manifest not restored/);
  }
  write(manifest, empty);
  for (const file of [visible, hidden]) {
    for (const doc of [lock({ 'node_modules/leaf': {} }), { ...lock({}), dependencies: { leaf: {} } },
      lock({ '': { dependencies: { leaf: '1' } } }), lock([]), { lockfileVersion: 2, packages: {} }]) {
      write(file, doc);
      assert.throws(check);
    }
    write(file, lock({}));
  }
  check();
  unlinkSync(hidden);
  check();
  unlinkSync(visible);
  assert.throws(check, /npm metadata/);
});

function installed(t) {
  const f = fixture(t);
  const name = 'web-collector-core', path = 'node_modules/' + name;
  const spec = 'file:../sample.tgz', dependencies = { [name]: spec };
  const present = { [path]: { resolved: spec }, 'node_modules/leaf': { version: '1.0.0' } };
  const current = lock({ '': { dependencies }, ...present, 'node_modules/foreign': { optional: true } });
  const cli = join(f.root, path, 'dist/cli/index.js');
  mkdirSync(join(cli, '..'), { recursive: true });
  writeFileSync(cli, 'fixture', { mode: 0o755 });
  const command = join(f.bin, 'web-collector' + (process.platform === 'win32' ? '.cmd' : ''));
  if (process.platform === 'win32') writeFileSync(command, 'fixture');
  else symlinkSync(cli, command);
  write(f.manifest, { ...empty, dependencies });
  write(f.hidden, lock(present));
  const check = (doc = current) => checkInstall(f.root, join(f.dir, 'sample.tgz'), { name }, doc,
    { 'node_modules/leaf': [] });
  check();
  return { ...f, current, present, path, cli, command, check };
}

test('Installed consumer binds archive, root declaration and only physically installed lock entries', t => {
  const { current, present, path, check, hidden, manifest } = installed(t);
  for (const key of ['', path]) {
    const doc = structuredClone(current);
    doc.packages[key] = {};
    assert.throws(() => check(doc), /Consumer (archive|lock root)/);
  }
  for (const rows of [{}, { [path]: present[path] }, { ...present, 'node_modules/foreign': {} },
    { ...present, 'node_modules/leaf': { version: '2.0.0' } }]) {
    write(hidden, lock(rows));
    assert.throws(check, /Hidden installation lock/);
  }
  write(hidden, lock(present));
  check();
  write(manifest, empty);
  assert.throws(check, /Consumer manifest/);
});

test('Reinstalled CLI must have a usable npm command pointing to the installed entry', t => {
  const { check, cli, command, manifest } = installed(t);
  if (process.platform !== 'win32') {
    chmodSync(cli, 0o644);
    assert.throws(check, { code: 'EACCES' });
    chmodSync(cli, 0o755);
  }
  unlinkSync(command);
  assert.throws(check, /Missing installed command/);
  if (process.platform === 'win32') writeFileSync(command, '');
  else symlinkSync(manifest, command);
  assert.throws(check);
});

test('Uninstall and reinstall preserve every run, projection, session and cleanup artifact', t => {
  const { dir } = fixture(t);
  const data = join(dir, 'data');
  const files = ['runs/first/events.jsonl', 'runs/other/records.jsonl', 'runs/other/run.sqlite',
    'runs/other/state.json', 'exports/other/out.csv', 'sessions/source/native/state.json', 'cleanup/old/receipt.json'];
  for (const path of files) {
    mkdirSync(join(data, path, '..'), { recursive: true });
    writeFileSync(join(data, path), 'abc');
  }
  const saved = dataDigest(data);
  for (const path of files) {
    const file = join(data, path);
    writeFileSync(file, 'xyz');
    assert.notEqual(dataDigest(data), saved);
    writeFileSync(file, 'abc');
    renameSync(file, join(dir, 'held'));
    assert.notEqual(dataDigest(data), saved);
    renameSync(join(dir, 'held'), file);
    assert.equal(dataDigest(data), saved);
  }
  const extra = join(data, 'extra');
  mkdirSync(extra);
  assert.notEqual(dataDigest(data), saved);
  symlinkSync(data, join(extra, 'cycle'), 'junction');
  assert.throws(() => dataDigest(data), /Unexpected consumer data/);
});
