import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { source } from './fixture.mjs';

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const unavailable = { code: 'CAPABILITY_UNAVAILABLE', stage: 'preflight' };
const client = 'export { Impit } from ' + JSON.stringify(import.meta.resolve('impit'));

// Leave the original entry, its replacement and the package manifest intact.
// Only the route from the selected package to its entry changes.
async function installation(t, kind = 'directory', inner) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 's51-links-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'pkg'), data_dir = join(base, 'data');
  await mkdir(root);
  await mkdir(data_dir);
  for (const file of ['dist', 'package.json', 'browsers.lock.json'])
    await cp(file, join(root, file), { recursive: true });
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  const dep = join(root, 'dist/node_modules/impit');
  const first = join(dep, 'first'), second = join(dep, 'second');
  const file = kind === 'file', entry = dir => join(dir, 'index.js');
  for (const dir of [first, second]) {
    await mkdir(dir, { recursive: true });
    await writeFile(entry(dir), client);
    if (inner) await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', ...inner }));
  }
  const alias = join(dep, file ? 'index.js' : 'current');
  const link = dir => symlink(file ? entry(dir) : dir, alias, file ? 'file' : 'junction');
  await link(first);
  const unused = join(dep, 'unused');
  await symlink(first, unused, 'junction');
  const selected = './current/index.js';
  const routes = {
    main: { main: selected },
    extension: { main: './current/index' },
    file: { exports: './index.js' },
    directory: { exports: selected },
    conditional: { exports: { './other': './unused/index.js',
      '.': { require: './unused/index.js', node: { import: selected }, default: './unused/index.js' } } },
    array: { exports: [{ custom: './unused/index.js' }, selected] },
  };
  const metadata = join(dep, 'package.json');
  const manifest = version => writeFile(metadata, JSON.stringify({ name: 'impit', version, type: 'module', ...routes[kind] }));
  await manifest('1.2.3');
  const switchEntry = async () => { await rename(alias, alias + '-old'); await link(second); };
  const switchUnused = async () => {
    await rename(unused, unused + '-old');
    await symlink(second, unused, 'junction');
  };
  const preload = async () => {
    const caller = join(root, 'dist/backends/caller.mjs');
    await writeFile(caller, "export default import.meta.resolve('impit')");
    assert.equal((await import(pathToFileURL(caller))).default, pathToFileURL(entry(first)).href);
  };
  const doctor = () => JSON.parse(execFileSync(process.execPath, [join(root, 'dist/cli/index.js'), 'doctor'],
    { encoding: 'utf8', timeout: 30000 })).backends.impit;
  const sdk = await import(pathToFileURL(join(root, 'dist/index.js')));
  const options = { data_dir, pause_signal: AbortSignal.abort() };
  const collect = () => Array.fromAsync(sdk.collect(request, { ...options, source: source() }));
  return { sdk, doctor, collect, options, switchEntry, switchUnused, preload, manifest,
    first: entry(first), second: entry(second) };
}

for (const kind of ['main', 'extension', 'file', 'directory', 'conditional', 'array']) {
  test('S5.1 Impit linked entry changes / ' + kind, async t => {
    const app = await installation(t, kind);
    assert.equal((await app.sdk.capabilities()).backends.impit.path, app.first);
    await app.switchEntry();
    assert.equal(app.doctor().path, app.second);
    const report = await app.sdk.capabilities();
    assert.equal(report.backends.impit.path, null);
    assert.equal(report.backends.impit.available, false);
    assert.equal(report.backends.impit.version, '1.2.3');
    assert.ok(!JSON.stringify(report).includes(app.first));
    await assert.rejects(app.collect(), unavailable);
    assert.deepEqual(await readdir(app.options.data_dir), []);
  });
}

for (const caller of ['versions', 'external']) test('S5.1 cached Impit link before load / ' + caller, async t => {
  const app = await installation(t);
  if (caller === 'versions') assert.equal(app.sdk.versions().impit, '1.2.3');
  else await app.preload();
  await app.switchEntry();
  await assert.rejects(app.collect(), unavailable);
  assert.deepEqual(await readdir(app.options.data_dir), []);
});

for (const name of ['impit', 'build-output']) test('S5.1 bind Impit root version despite nested ' + name, async t => {
  const app = await installation(t, 'directory', { name, version: '9.9.9' });
  const report = await app.sdk.capabilities();
  assert.equal(report.backends.impit.path, app.first);
  assert.equal(report.versions.impit, '1.2.3');
  assert.equal(app.doctor().version, '1.2.3');
  const [first] = await app.collect();
  assert.equal(first.data.versions.impit, '1.2.3');
  await app.manifest('1.2.4');
  assert.equal(app.sdk.versions().impit, '1.2.4');
  await assert.rejects(app.sdk.resume(first.run_id, app.options).next(), { code: 'RESUME_INCOMPATIBLE', stage: 'recovery' });
});

test('S5.1 switching the selected link leaves paused outputs untouched', async t => {
  const app = await installation(t);
  const [first] = await app.collect();
  const events = join(app.options.data_dir, 'runs', first.run_id, 'events.jsonl');
  const before = await readFile(events);
  await app.switchEntry();
  await assert.rejects(app.sdk.resume(first.run_id, app.options).next(), unavailable);
  assert.deepEqual(await readFile(events), before);
});

test('S5.1 changing an unselected require or subpath link does not stop Impit', async t => {
  const app = await installation(t, 'conditional');
  assert.equal((await app.sdk.capabilities()).backends.impit.path, app.first);
  await app.switchUnused();
  assert.deepEqual((await app.sdk.capabilities()).backends.impit, app.doctor());
  assert.equal((await app.collect()).at(-1).type, 'run_paused');
});
