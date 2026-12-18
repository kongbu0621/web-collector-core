import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ImpitBackend } from '../dist/backends/impit.js';
import { capabilities, collect, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const request = { schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1/'] };
const paused = data_dir => ({ data_dir, pause_signal: AbortSignal.abort() });
const unavailable = message => ({ code: 'CAPABILITY_UNAVAILABLE', stage: 'preflight', message });
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 's51-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Leave core, the config validator and the extractor on healthy copies.
// Only imports from the HTTP backend see the changed dependency.
async function installation(t, name, body) {
  const dir = await temp(t), root = join(dir, 'package');
  const backend = join(root, 'dist/backends');
  await mkdir(root);
  for (const p of ['dist', 'package.json', 'browsers.lock.json'])
    await cp(p, join(root, p), { recursive: true });
  await symlink(await realpath('node_modules'), join(root, 'node_modules'), 'junction');
  if (name.endsWith('.js')) {
    await rename(join(backend, name), join(backend, 'original.js'));
    if (body) await writeFile(join(backend, name), body);
  } else {
    const pkg = join(backend, 'node_modules', name);
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', exports: './index.js' }));
    await writeFile(join(pkg, 'index.js'), body);
  }
  const sdk = await import(pathToFileURL(join(root, 'dist/index.js')));
  return { sdk, cli: join(root, 'dist/cli/index.js'), data_dir: join(dir, 'data') };
}

for (const [label, name, body] of [
  ['missing backend', 'impit.js'],
  ['missing exchange', 'http-exchange.js'],
  ['missing status classifier', 'impit.js', 'export * from "./original.js"; export const statusError = null'],
  ['missing load', 'cheerio', 'export default null'],
  ['invalid document', 'cheerio', 'export const load = () => ({})'],
  ['load failed', 'cheerio', 'export function load() { throw Error("private-fixture-error") }'],
  ['missing jar', 'tough-cookie', 'export default null'],
  ['jar constructor failed', 'tough-cookie', 'export class CookieJar { constructor() { throw Error("private-fixture-error") } }'],
  ['missing cookie read', 'tough-cookie', 'export class CookieJar { setCookie() {} }'],
  ['missing cookie write', 'tough-cookie', 'export class CookieJar { getCookieString() {} }'],
  ['parser failed', 'robots-parser', 'export default () => { throw Error("private-fixture-error") }'],
  ['missing allowance', 'robots-parser', 'export default () => ({ getCrawlDelay() {} })'],
  ['missing delay', 'robots-parser', 'export default () => ({ isAllowed() {} })'],
  ['working parser', 'robots-parser', 'export { default } from ' + JSON.stringify(import.meta.resolve('robots-parser'))],
]) test('S5.1 HTTP preflight / ' + label, async t => {
  const { sdk, cli, data_dir } = await installation(t, name, body);
  const ok = label === 'working parser';
  const report = await sdk.capabilities({ data_dir });
  const child = spawnSync(process.execPath, [cli, 'doctor', '--data-dir', data_dir], { encoding: 'utf8', timeout: 30000 });
  assert.ifError(child.error);
  assert.deepEqual(JSON.parse(child.stdout), report);
  assert.doesNotMatch(child.stdout + child.stderr, /private-fixture-error|original\.js|s51-http-/);
  assert.equal(child.status, ok ? 0 : 2);
  assert.equal(report.storage_available, true);
  assert.equal(report.backends.impit.available, ok);
  assert.equal(report.backends.impit.path, fileURLToPath(import.meta.resolve('impit')));
  assert.equal(report.backends.impit.version, report.versions.impit);
  const start = mode => Array.fromAsync(sdk.collect(request, { ...paused(data_dir), source: source({ mode }) }));
  if (ok) {
    assert.equal(report.backends.impit.reason, null);
    assert.equal((await start('http')).at(-1).type, 'run_paused');
  } else {
    const reason = report.backends.impit.reason;
    assert.match(reason, name === 'robots-parser' ? /robots-parser/ : /HTTP backend/);
    for (const mode of ['http', 'auto']) await assert.rejects(start(mode), unavailable(reason));
    assert.deepEqual(await readdir(data_dir), []);
  }
});

// Recheck the loaded backend on resume, before even repairing derived files.
for (const method of ['start', 'close', 'fetch', 'ensureRobots', 'pace']) {
  test('S5.1 HTTP resume without ' + method, async t => {
    const data = await temp(t);
    const [first] = await Array.fromAsync(collect(request, { ...paused(data), source: source() }));
    const events = join(data, 'runs', first.run_id, 'events.jsonl');
    const saved = await readFile(events);
    const repair = t.mock.method(RunStore.prototype, 'repairOutputs');
    const retry = () => Array.fromAsync(resume(first.run_id, paused(data)));
    const original = Object.getOwnPropertyDescriptor(ImpitBackend.prototype, method);
    try {
      Object.defineProperty(ImpitBackend.prototype, method, { value: undefined, configurable: true });
      const { backends } = await capabilities();
      assert.equal(backends.impit.available, false);
      assert.match(backends.impit.reason, /HTTP backend/);
      await assert.rejects(retry(), unavailable(backends.impit.reason));
      assert.equal(repair.mock.callCount(), 0);
      assert.deepEqual(await readFile(events), saved);
    } finally {
      Object.defineProperty(ImpitBackend.prototype, method, original);
    }
    assert.equal((await retry()).at(-1).type, 'run_paused');
    assert.equal(repair.mock.callCount(), 1);
  });
}
