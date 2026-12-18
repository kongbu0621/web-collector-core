import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { source } from './fixture.mjs';

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const unavailable = { code: 'CAPABILITY_UNAVAILABLE', stage: 'preflight' };
const client = 'export { Impit } from ' + JSON.stringify(import.meta.resolve('impit'));

// Keep both working files in place throughout the test. Only the package
// selection changes. A new CLI process has no cached module or resolution.
async function installation(t, kind, duringLoad = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 's51-impit-package-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'pkg'), data_dir = join(dir, 'data');
  await mkdir(root);
  await mkdir(data_dir);
  for (const file of ['dist', 'package.json', 'browsers.lock.json'])
    await cp(file, join(root, file), { recursive: true });
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  const modules = join(root, 'dist/node_modules'), link = join(modules, 'impit');
  const first = kind === 'link' ? join(dir, 'first') : link;
  const next = kind === 'link' ? join(dir, 'next') : link;
  const version = kind === 'same version' ? '1.0.0' : '2.0.0';
  const second = kind === 'version only' ? 'one.js' : 'two.js';
  const manifest = (file, version) => JSON.stringify({ name: 'impit', type: 'module', version,
    ...(kind === 'main' ? { main: file } : { exports: { import: './' + file, require: './' + file } }),
  });
  await mkdir(modules);
  await mkdir(first);
  if (kind === 'link') {
    await symlink(first, link, 'junction');
    await mkdir(next);
  }
  const update = manifest(second, version);
  const effect = duringLoad ? `import { writeFileSync } from 'node:fs';
    writeFileSync(new URL('./package.json', import.meta.url), ${JSON.stringify(update)});` : '';
  const entry = join(first, 'one.js');
  await writeFile(entry, effect + client);
  if (second !== 'one.js') await writeFile(join(next, second), client);
  await writeFile(join(first, 'package.json'), manifest('one.js', '1.0.0'));
  const change = async () => {
    if (kind === 'link') {
      await rename(link, link + '-old');
      await symlink(next, link, 'junction');
    }
    await writeFile(join(next, 'package.json'), update);
  };
  const doctor = () => {
    const cli = spawnSync(process.execPath, [join(root, 'dist/cli/index.js'), 'doctor'], { encoding: 'utf8', timeout: 30000 });
    assert.ifError(cli.error);
    assert.equal(cli.status, 0, cli.stderr);
    return JSON.parse(cli.stdout).backends.impit;
  };
  const sdk = await import(pathToFileURL(join(root, 'dist/index.js')));
  return { sdk, data_dir, change, doctor, entry, next: join(next, second), version };
}

for (const kind of ['main', 'exports', 'link', 'same version', 'version only']) {
  test('S5.1 cached Impit package / ' + kind, async t => {
    const { sdk, data_dir, change, doctor, entry, next, version } = await installation(t, kind);
    const first = await sdk.capabilities();
    assert.equal(first.backends.impit.path, entry);
    assert.equal(first.backends.impit.available, true);
    await change();
    const fresh = doctor();
    assert.equal(fresh.path, next);
    assert.equal(fresh.version, version);
    assert.equal(fresh.available, true);
    const report = await sdk.capabilities();
    assert.equal(report.backends.impit.available, false);
    assert.equal(report.backends.impit.path, null);
    assert.match(report.backends.impit.reason, /Impit/);
    assert.equal(report.versions.impit, version);
    assert.equal(report.backends.impit.version, version);
    assert.equal(sdk.versions().impit, version);
    assert.equal(first.versions.impit, '1.0.0');
    assert.ok(!JSON.stringify(report).includes(entry));
    await assert.rejects(Array.fromAsync(sdk.collect(request, { data_dir, source: source(), pause_signal: AbortSignal.abort() })), unavailable);
    assert.deepEqual(await readdir(data_dir), []);
  });
}

for (const kind of ['exports', 'link']) test('S5.1 versions before Impit import / ' + kind, async t => {
  const { sdk, change, data_dir } = await installation(t, kind);
  assert.equal(sdk.versions().impit, '1.0.0');
  await change();
  await assert.rejects(Array.fromAsync(sdk.collect(request, { data_dir, source: source(), pause_signal: AbortSignal.abort() })), unavailable);
  assert.deepEqual(await readdir(data_dir), []);
});

for (const kind of ['same version', 'link']) test('S5.1 paused Impit task after package change / ' + kind, async t => {
  const { sdk, change, data_dir } = await installation(t, kind);
  const options = { data_dir, pause_signal: AbortSignal.abort() };
  const [first] = await Array.fromAsync(sdk.collect(request, { ...options, source: source() }));
  const run = join(data_dir, 'runs', first.run_id);
  const events = join(run, 'events.jsonl'), before = await readFile(events);
  await change();
  const expected = kind === 'link' ? { code: 'RESUME_INCOMPATIBLE', stage: 'recovery' } : unavailable;
  await assert.rejects(Array.fromAsync(sdk.resume(first.run_id, options)), expected);
  assert.deepEqual(await readFile(events), before);
});

test('S5.1 Impit manifest changes while import is pending', async t => {
  const { sdk } = await installation(t, 'exports', true);
  const results = await Promise.all(Array.from({ length: 4 }, () => sdk.capabilities()));
  for (const { backends } of results) {
    assert.equal(backends.impit.path, null);
    assert.equal(backends.impit.available, false);
    assert.equal(backends.impit.version, '2.0.0');
  }
});

test('S5.1 Impit version and path reflect the same installation after the write probe', async t => {
  const { sdk, change, data_dir, version } = await installation(t, 'exports');
  const open = fs.promises.open;
  let changes = 0;
  fs.promises.open = async (path, ...args) => {
    if (String(path).startsWith(join(data_dir, '.write-probe-'))) {
      await change();
      changes++;
    }
    return open(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const report = await sdk.capabilities({ data_dir });
    assert.equal(changes, 1);
    assert.equal(report.data_directory.writable, true);
    assert.deepEqual(await readdir(data_dir), []);
    assert.equal(report.versions.impit, version);
    assert.equal(report.backends.impit.version, sdk.versions().impit);
    assert.equal(report.backends.impit.path, null);
    assert.equal(report.backends.impit.available, false);
  } finally {
    fs.promises.open = open;
    syncBuiltinESMExports();
  }
});

test('S5.1 unchanged linked Impit package remains usable', async t => {
  const { sdk, entry, data_dir, doctor } = await installation(t, 'link');
  assert.deepEqual((await sdk.capabilities()).backends.impit, doctor());
  const options = { data_dir, pause_signal: AbortSignal.abort() };
  const [first] = await Array.fromAsync(sdk.collect(request, { ...options, source: source() }));
  await writeFile(entry + '.note', 'unrelated');
  assert.equal((await sdk.capabilities()).backends.impit.path, entry);
  assert.equal((await Array.fromAsync(sdk.resume(first.run_id, options))).at(-1).type, 'run_paused');
});
