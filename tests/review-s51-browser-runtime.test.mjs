import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixture, source } from './fixture.mjs';

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const unavailable = { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_preflight' };
const pause = (sdk, options, mode) => Array.fromAsync(sdk.collect(request, {
  ...options, source: source({ mode }), pause_signal: AbortSignal.abort(),
}));

// Keep the browser installation valid while varying only the JS runtime.
// A successful launch probe does not exercise the collection adapter.
async function installation(t, file, content) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 's51-browser-runtime-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'pkg'), dist = join(root, 'dist'), manifest = join(dir, 'manifest.json');
  await cp('dist', dist, { recursive: true });
  await cp('package.json', join(root, 'package.json'));
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  const data_dir = join(dir, 'data');
  await mkdir(data_dir);
  const path = join(dir, 'bin'), builds = {}, locations = { schema_version: '1' };
  await writeFile(path, 'sample', { mode: 0o700 });
  for (const [key, build] of [['chromium', 'chromium-full'], ['camoufox', 'camoufox']]) {
    builds[build] = { version: '1.2.3', executable: 'bin', files: { bin: createHash('sha256').update('sample').digest('hex') } };
    locations[key] = { build, directory: dir };
  }
  await writeFile(manifest, JSON.stringify(locations));
  await writeFile(join(root, 'browsers.lock.json'), JSON.stringify({
    schema_version: '1', platform: process.platform + '-' + process.arch, builds,
  }));
  await writeFile(join(dist, 'core/doctor-probe.js'),
    'export async function probeBrowser() { return { verified:true, cleanup_failed:false }; }');
  if (file?.endsWith('.js')) {
    const target = join(dist, 'backends', file);
    if (content === undefined) await rm(target);
    else await writeFile(target, content);
  } else if (file) {
    const pkg = join(dist, 'backends/node_modules', file);
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({
      name: file, type: 'module', version: '1.0.0', exports: { import: './entry.js' },
    }));
    if (content) await writeFile(join(pkg, 'entry.js'), typeof content === 'function' ? content(path) : content);
  }
  const sdk = await import(pathToFileURL(join(dist, 'index.js')));
  return { sdk, dist, path, options: { data_dir, browser_manifest: manifest } };
}

for (const [label, file, body] of [
  ['absent adapter', 'browser.js'],
  ['absent resources', 'browser-resources.js'],
  ['absent error mapping', 'browser-errors.js'],
  ['import failure', 'browser.js', 'throw Error("private-runtime-error")'],
  ['missing fetch', 'browser.js', 'export class BrowserBackend { close() {} }'],
  ['missing close', 'browser.js', 'export class BrowserBackend { fetch() {} }'],
  ['healthy'],
]) test('S5.1 browser collection runtime / ' + label, async t => {
  const { sdk, options, dist, path } = await installation(t, file, body);
  const ok = !file;
  const result = await sdk.capabilities(options);
  const cli = spawnSync(process.execPath, [join(dist, 'cli/index.js'), 'doctor',
    '--data-dir', options.data_dir, '--browser-manifest', options.browser_manifest], { encoding: 'utf8', timeout: 30000 });
  assert.ifError(cli.error);
  assert.doesNotMatch(cli.stderr + cli.stdout, /private-runtime-error|ERR_MODULE_NOT_FOUND/);
  assert.deepEqual(JSON.parse(cli.stdout), result);
  assert.equal(cli.status, ok ? 0 : 2);
  assert.equal(result.backends.impit.available, true);
  for (const [key, mode] of [['chromium', 'browser'], ['camoufox', 'stealth']]) {
    const info = result.backends[key];
    assert.equal(info.available, ok);
    assert.equal(info.launch_verified, true);
    assert.equal(info.request_guard_verified, true);
    assert.equal(info.path, path);
    assert.equal(info.version, '1.2.3');
    if (ok) assert.equal((await pause(sdk, options, mode)).at(-1).type, 'run_paused');
    else {
      assert.match(info.reason, /browser.*backend/i);
      await assert.rejects(pause(sdk, options, mode), { ...unavailable, message: info.reason });
      assert.deepEqual(await readdir(options.data_dir), []);
    }
  }
  assert.equal((await pause(sdk, options, 'http')).at(-1).type, 'run_paused');
});

const usable = '{ launch() { throw Error("must not launch during preflight") } }';
for (const [label, file, body, blocked] of [
  ['Chromium export', 'playwright', `export const chromium={}, firefox=${usable}`, ['browser']],
  ['Firefox export', 'playwright', `export const chromium=${usable}, firefox=null`, ['stealth']],
  ['Playwright import', 'playwright', 'throw Error("private-runtime-error")', ['browser', 'stealth']],
  ['Camoufox worker', 'camoufox-options-worker.js', undefined, ['stealth']],
  ['Camoufox module entry', 'camoufox-js', undefined, ['stealth']],
  ['Camoufox isolated import', 'camoufox-js',
    'if (!process.env.CAMOUFOX_INSTALL_DIR) throw Error("do not import in the parent"); export function launchOptions() {}', []],
]) test('S5.1 selected browser launcher / ' + label, async t => {
  const { sdk, options } = await installation(t, file, body);
  for (const mode of blocked) {
    await assert.rejects(pause(sdk, options, mode), unavailable);
    assert.deepEqual(await readdir(options.data_dir), []);
  }
  for (const mode of ['http', 'auto', 'browser', 'stealth'].filter(mode => !blocked.includes(mode)))
    assert.equal((await pause(sdk, options, mode)).at(-1).type, 'run_paused');
});

test('S5.1 Camoufox worker directory is not a runnable module', async t => {
  const { sdk, options, dist } = await installation(t, 'camoufox-options-worker.js');
  await mkdir(join(dist, 'backends/camoufox-options-worker.js'));
  await assert.rejects(pause(sdk, options, 'stealth'), unavailable);
  assert.deepEqual(await readdir(options.data_dir), []);
  assert.equal((await pause(sdk, options, 'browser')).at(-1).type, 'run_paused');
});

test('S5.1 preflight rechecks browser files after importing the launcher', async t => {
  const { sdk, options, path } = await installation(t, 'playwright', bin => `
    import { writeFile } from 'node:fs/promises';
    await writeFile(${JSON.stringify(bin)}, 'updated');
    export const chromium = ${usable}, firefox = ${usable};
  `);
  await assert.rejects(pause(sdk, options, 'browser'), unavailable);
  assert.equal(await readFile(path, 'utf8'), 'updated');
  assert.deepEqual(await readdir(options.data_dir), []);
});

test('S5.1 missing browser adapter leaves paused outputs untouched until repaired', async t => {
  const healthy = await installation(t);
  const [first] = await pause(healthy.sdk, healthy.options, 'browser');
  const { sdk, dist } = await installation(t, 'browser.js');
  const { RunStore } = await import(pathToFileURL(join(dist, 'storage/run-store.js')));
  const repair = t.mock.method(RunStore.prototype, 'repairOutputs');
  const path = join(healthy.options.data_dir, 'runs', first.run_id, 'events.jsonl');
  const before = await readFile(path);
  const resume = client => Array.fromAsync(client.resume(first.run_id, { ...healthy.options, pause_signal: AbortSignal.abort() }));
  await assert.rejects(resume(sdk), unavailable);
  assert.equal(repair.mock.callCount(), 0);
  assert.deepEqual(await readFile(path), before);
  assert.equal((await resume(healthy.sdk)).at(-1).type, 'run_paused');
});

for (const first of ['chromium', 'impit']) test('S5.1 missing browser adapter with auto starting on ' + first, async t => {
  const { sdk, options } = await installation(t, 'browser.js');
  const site = await fixture();
  t.after(() => site.close());
  const order = first === 'impit' ? ['impit', 'chromium'] : ['chromium', 'impit'];
  const events = await Array.fromAsync(sdk.collect({ ...request, seed_urls: [site.base + '/ok'] }, {
    ...options, source: source({ mode: 'auto', allowed_backends: order, respect_robots_txt: false,
      limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } }),
  }));
  assert.equal(events.at(-1).data.status, 'success');
  const attempts = events.filter(e => e.type === 'attempt_result').map(e => e.data);
  assert.deepEqual(attempts.map(a => a.backend), first === 'impit' ? ['impit'] : order);
  if (first === 'chromium') {
    assert.equal(attempts[0].error.code, unavailable.code);
    assert.equal(attempts[0].error.stage, unavailable.stage);
  }
  assert.deepEqual(site.hits.map(h => h.url), ['/ok']);
});
