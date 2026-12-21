import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BasicCrawler } from '@crawlee/basic';
import { RequestQueue } from '@crawlee/core';
import { FileSystemStorageBackend } from '@crawlee/fs-storage';
import { Impit } from 'impit';
import * as installed from '../dist/index.js';
import { source } from './fixture.mjs';

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const options = data_dir => ({ source: source({ mode: 'http' }), data_dir, pause_signal: AbortSignal.abort() });
const error = message => ({ code: 'CAPABILITY_UNAVAILABLE', stage: 'preflight', message });
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 's51-modules-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// The overlay packages live under a private dist/ tree. The shared dependency
// tree is only a fallback and is never modified.
async function copy(t) {
  const root = join(await temp(t), 'package');
  await mkdir(root);
  for (const file of ['dist', 'package.json', 'browsers.lock.json'])
    await cp(file, join(root, file), { recursive: true });
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  return root;
}
async function overlay(dir, name, body, version = '1.2.3', entries = './index.js') {
  const base = join(dir, 'node_modules', name);
  await mkdir(base, { recursive: true });
  await writeFile(join(base, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: entries }));
  const entry = join(base, 'index.js');
  await writeFile(entry, body);
  return realpath(entry);
}
async function diagnose(root, available) {
  const sdk = await import(pathToFileURL(join(root, 'dist/index.js')));
  const data = join(dirname(root), 'data');
  const report = await sdk.capabilities({ data_dir: data });
  const child = spawnSync(process.execPath, [join(root, 'dist/cli/index.js'), 'doctor', '--data-dir', data],
    { encoding: 'utf8', timeout: 30000 });
  assert.ifError(child.error);
  assert.deepEqual(JSON.parse(child.stdout), report);
  assert.equal(child.status, available ? 0 : 2, child.stderr);
  assert.equal(report.backends.impit.available, available);
  assert.deepEqual(report.versions, sdk.versions());
  assert.deepEqual(report.data_directory, { checked: true, writable: true });
  assert.doesNotMatch(child.stdout + child.stderr, /private-fixture-error|missing-entry/);
  if (!available) {
    await assert.rejects(sdk.collect(request, options(data)).next(), error(report.backends.impit.reason));
    assert.deepEqual(await readdir(data), []);
  } else {
    const events = await Array.fromAsync(sdk.collect(request, options(data)));
    assert.deepEqual(events[0].data.versions, report.versions);
    assert.equal(events.at(-1).type, 'run_paused');
  }
  return report;
}

for (const [name, body, good] of [
  ['working', 'export { Impit } from ' + JSON.stringify(import.meta.resolve('impit')), true],
  ['no fetch', 'export class Impit {}', false],
  ['constructor failed', 'export class Impit { constructor() { throw Error("private-fixture-error") } }', false],
]) test('S5.1 backend-local Impit ' + name, async t => {
  const root = await copy(t);
  const entry = await overlay(join(root, 'dist/backends'), 'impit', body, '0.14.11',
    { import: './index.js', require: './missing-entry.js' });
  const report = await diagnose(root, good);
  assert.equal(report.backends.impit.path, good ? entry : null);
  assert.equal(report.backends.impit.version, '0.14.11');
  assert.equal(report.versions.impit, '0.14.11');
});

for (const [name, body] of [
  ['unloadable', 'throw Error("private-fixture-error"); export default null'],
  ['no parser', 'export default {}'],
  ['missing default', 'export const parse = () => {}'],
]) test('S5.1 HTTP parser ' + name + ' while Crawlee has a good copy', async t => {
  const root = await copy(t);
  await overlay(join(root, 'dist/backends'), 'robots-parser', body);
  const report = await diagnose(root, false);
  assert.match(report.backends.impit.reason, /robots-parser/);
  assert.equal(report.backends.impit.path, fileURLToPath(import.meta.resolve('impit')));
  assert.equal(report.storage_available, true);
});

for (const [name, entries, good] of [
  ['import only', { import: './index.js' }, true],
  ['missing require', { import: './index.js', require: './missing-entry.js' }, true],
  ['missing import', { import: './missing-entry.js', require: './index.js' }, false],
  ['require only', { require: './index.js' }, false],
]) test('S5.1 nested native storage ' + name, async t => {
  const root = await copy(t);
  const wrapper = join(root, 'dist/core/node_modules/@crawlee/fs-storage');
  const original = dirname(fileURLToPath(import.meta.resolve('@crawlee/fs-storage')));
  await cp(original, wrapper, { recursive: true, filter: path => !path.endsWith('node_modules') });
  await overlay(wrapper, '@crawlee/fs-storage-native',
    'export * from ' + JSON.stringify(import.meta.resolve('@crawlee/fs-storage-native')), '0.2.7', entries);
  const { FileSystemStorageBackend: Storage } = await import(pathToFileURL(join(wrapper, 'index.js')));
  const backend = new Storage({ localDataDirectory: join(dirname(root), 'queue') });
  try {
    const opened = backend.createRequestQueueBackend();
    if (good) await opened;
    else await assert.rejects(opened, { code: name === 'require only' ? 'ERR_PACKAGE_PATH_NOT_EXPORTED' : 'ERR_MODULE_NOT_FOUND' });
  } finally { await backend.teardown(); }
  const report = await diagnose(root, good);
  assert.equal(report.storage_available, good);
  if (good) assert.equal(report.versions['@crawlee/fs-storage-native'], '0.2.7');
});

test('S5.1 native lookup preserves caller hooks across failure and retry', async () => {
  const name = '@crawlee/fs-storage-native';
  const wrapper = import.meta.resolve('@crawlee/fs-storage');
  const direct = import.meta.resolve(name);
  const seen = [];
  let reject = true;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === name) {
        seen.push([context.parentURL, context.conditions.includes('import')]);
        if (reject && context.parentURL === wrapper) throw Error('private-fixture-error');
      }
      return next(specifier, context);
    },
  });
  try {
    assert.equal(installed.versions()[name], 'unavailable');
    assert.equal(import.meta.resolve(name), direct);
    reject = false;
    assert.notEqual(installed.versions()[name], 'unavailable');
    assert.equal(import.meta.resolve(name), direct);
    assert.deepEqual(seen, [[wrapper, true], [import.meta.url, true], [wrapper, true], [import.meta.url, true]]);
  } finally { hooks.deregister(); }
});

// A failed preflight must not advance a paused run. Restore the method in
// this same process and exercise the original run again.
for (const [owner, method, reason] of [
  [Impit.prototype, 'fetch', /Impit/],
  [FileSystemStorageBackend.prototype, 'createRequestQueueBackend', /storage/],
  [FileSystemStorageBackend.prototype, 'teardown', /storage/],
  [RequestQueue, 'open', /scheduler/],
  ...['run', 'addRequests', 'stop', 'destroy'].map(key => [BasicCrawler.prototype, key, /scheduler/]),
]) test('S5.1 missing method during recovery ' + method, async t => {
  const data = await temp(t);
  const [first] = await Array.fromAsync(installed.collect(request, options(data)));
  const events = join(data, 'runs', first.run_id, 'events.jsonl');
  const original = await readFile(events);
  const resume = () => installed.resume(first.run_id, { data_dir: data, pause_signal: AbortSignal.abort() });
  const descriptor = Object.getOwnPropertyDescriptor(owner, method);
  try {
    Object.defineProperty(owner, method, { value: undefined, configurable: true });
    const report = await installed.capabilities();
    assert.equal(report.backends.impit.available, false);
    assert.match(report.backends.impit.reason, reason);
    assert.equal(report.storage_available, owner !== FileSystemStorageBackend.prototype);
    await assert.rejects(resume().next(), error(report.backends.impit.reason));
    assert.deepEqual(await readFile(events), original);
  } finally {
    if (descriptor) Object.defineProperty(owner, method, descriptor);
    else delete owner[method];
  }
  assert.equal((await installed.capabilities()).backends.impit.available, true);
  assert.equal((await Array.fromAsync(resume())).at(-1).type, 'run_paused');
});
