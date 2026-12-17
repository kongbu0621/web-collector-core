import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { source } from './fixture.mjs';

// Overlay only the selected importer's dependencies in a private package.
// SDK calls share a module cache. Each CLI invocation starts a new process.
async function installation(t) {
  const temp = await mkdtemp(join(tmpdir(), 's51-versions-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'package');
  await mkdir(root);
  for (const name of ['dist', 'package.json', 'browsers.lock.json'])
    await cp(name, join(root, name), { recursive: true });
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  const cli = (...args) => {
    const child = spawnSync(process.execPath, [join(root, 'dist/cli/index.js'), ...args],
      { encoding: 'utf8', timeout: 30000 });
    assert.ifError(child.error);
    return { status: child.status, output: JSON.parse(child.stdout) };
  };
  const load = () => import(pathToFileURL(join(root, 'dist/index.js')));
  return { dist: join(root, 'dist'), data_dir: join(temp, 'data'), load, cli };
}

async function dependency(base, name, body) {
  const dir = join(base, 'node_modules', name);
  await mkdir(join(dir, 'esm'), { recursive: true });
  await writeFile(join(dir, 'esm/package.json'), '{"type":"module"}');
  const entry = join(dir, 'esm/entry.js');
  await writeFile(entry, body);
  const metadata = fields => writeFile(join(dir, 'package.json'),
    '{"exports":{"import":"./esm/entry.js"},' + fields + '}');
  const version = value => metadata(JSON.stringify({ name, version: value }).slice(1, -1));
  await version('7.1.0');
  return { dir, metadata, version, entry: await realpath(entry) };
}

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const unused = 'throw Error("diagnostics must not load browser packages")';
const reexport = name => 'export * from ' + JSON.stringify(import.meta.resolve(name));

for (const [name, scope] of [
  ['@crawlee/basic', 'core'], ['@crawlee/fs-storage', 'core'],
  ['cheerio', 'adapters'], ['sax', 'adapters'], ['zod', 'contracts'],
  ['tough-cookie', 'storage'], ['playwright', 'backends'], ['camoufox-js', 'backends'],
  ['better-sqlite3', 'camoufox'],
]) test('S5.1 version binding follows the import-only copy of ' + name, async t => {
  const { dist, data_dir, load, cli } = await installation(t);
  const base = scope === 'camoufox'
    ? (await dependency(join(dist, 'backends'), 'camoufox-js', unused)).dir
    : join(dist, scope);
  const body = ['camoufox-js', 'better-sqlite3'].includes(name) ? unused
    : name === 'sax' ? 'export { default } from ' + JSON.stringify(import.meta.resolve(name)) : reexport(name);
  const pkg = await dependency(base, name, body);
  const sdk = await load();
  const doctor = await sdk.capabilities();
  assert.equal(doctor.backends.impit.available, true);
  assert.deepEqual(cli('doctor'), { status: 0, output: doctor });
  const pause_signal = AbortSignal.abort();
  const [first] = await Array.fromAsync(sdk.collect(request, { source: source(), data_dir, pause_signal }));
  const run = join(data_dir, 'runs', first.run_id);
  const events = await readFile(join(run, 'events.jsonl'));
  const stored = JSON.parse(events.toString().split('\n')[0]);
  assert.deepEqual(first.data.versions, doctor.versions);
  assert.deepEqual(stored.data.versions, doctor.versions);
  const resume = () => sdk.resume(first.run_id, { data_dir, pause_signal });
  await pkg.version('7.1.1');
  await assert.rejects(resume().next(), { code: 'RESUME_INCOMPATIBLE', stage: 'recovery' });
  assert.equal(doctor.versions[name], '7.1.0');
  assert.equal(sdk.versions()[name], '7.1.1');
  assert.equal(cli('doctor').output.versions[name], '7.1.1');
  assert.deepEqual(await readFile(join(run, 'events.jsonl')), events);
  await pkg.version('7.1.0');
  assert.equal((await Array.fromAsync(resume())).at(-1).type, 'run_paused');
});

test('S5.1 the scope directory cannot supply a missing package name', async t => {
  const { dist, load, cli } = await installation(t);
  const name = '@crawlee/basic';
  const pkg = await dependency(join(dist, 'core'), name, reexport(name));
  await writeFile(join(pkg.dir, 'package.json'), '{"exports":"./esm/entry.js","version":"4.0.0"}');
  await writeFile(join(pkg.dir, '../package.json'), JSON.stringify({ name, version: '99.99.99' }));
  const report = await (await load()).capabilities();
  assert.deepEqual(cli('doctor'), { status: 0, output: report });
  assert.equal(report.backends.impit.available, true);
  assert.equal(report.versions[name], 'unavailable');
});

for (const [label, fields, expected] of [
  ['missing name', '"version":"1.0.0"', null],
  ['different name', '"name":"another","version":"1.0.0"', null],
  ['duplicate name', '"name":"another","name":"impit","version":"1.0.0"', null],
  ['duplicate version', '"name":"impit","version":"1.0.0","version":"2.0.0"', null],
  ['escaped duplicate', '"name":"impit","version":"1.0.0","vers\\u0069on":"2.0.0"', null],
  ['missing version', '"name":"impit"', null],
  ['type-only inner metadata', '"name":"impit","version":"1.0.0-rc.1+0001"', '1.0.0-rc.1+0001'],
]) test('S5.1 Impit package boundary with ' + label, async t => {
  const { dist, load, cli } = await installation(t);
  const base = join(dist, 'backends');
  const pkg = await dependency(base, 'impit', 'export { Impit } from ' + JSON.stringify(import.meta.resolve('impit')));
  await pkg.metadata(fields);
  // A same-named outer package must not supply the inner client's version.
  await writeFile(join(base, 'package.json'), '{"type":"module","name":"impit","version":"99.99.99"}');
  const sdk = await load();
  const report = await sdk.capabilities();
  assert.deepEqual(cli('doctor'), { status: 0, output: report });
  assert.equal(report.backends.impit.path, pkg.entry);
  assert.equal(report.backends.impit.available, true);
  assert.equal(report.backends.impit.version, expected);
  assert.equal(report.versions.impit, expected ?? 'unavailable');
  assert.deepEqual(report.versions, sdk.versions());
});
