import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { fixture, source } from './fixture.mjs';

// A private installation with two Chromium builds of the same version.
// The files exercise the real manifest and digest checks, never a browser binary.
const root = await mkdtemp(join(tmpdir(), 's51-mode-'));
const pkg = join(root, 'package'), manifest = join(root, 'manifest.json');
const shell = 'chromium-headless', full = 'chromium-full', version = '1.2.3';
const load = path => import(pathToFileURL(join(pkg, 'dist', path + '.js')));
let sdk, site, data, request;
before(async () => {
  await cp('dist', join(pkg, 'dist'), { recursive: true });
  await cp('package.json', join(pkg, 'package.json'));
  await symlink(await realpath('node_modules'), join(pkg, 'node_modules'), 'junction');
  const builds = {};
  for (const build of [shell, full, 'camoufox']) {
    await mkdir(join(root, build));
    await writeFile(join(root, build, 'bin'), build, { mode: 0o700 });
    builds[build] = { version, executable: 'bin', files: { bin: createHash('sha256').update(build).digest('hex') } };
  }
  await writeFile(join(pkg, 'browsers.lock.json'), JSON.stringify({ schema_version: '1', platform: process.platform + '-' + process.arch, builds }));
  sdk = await load('index');
  site = await fixture();
  request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
});
after(async () => {
  try { await site?.close(); } finally { await rm(root, { recursive: true, force: true }); }
});
beforeEach(async () => { data = await mkdtemp(join(root, 'data-')); });
const select = build => writeFile(manifest, JSON.stringify({ schema_version: '1',
  [build === 'camoufox' ? build : 'chromium']: { build, directory: join(root, build) } }));
const options = () => ({ data_dir: data, browser_manifest: manifest });
const start = (mode, headless, extra = {}) => Array.fromAsync(sdk.collect(request, {
  ...options(), source: source({ mode, browser: { headless }, respect_robots_txt: false,
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 }, ...extra }),
  pause_signal: mode === 'auto' ? undefined : AbortSignal.abort(),
}));

for (const outcome of ['response', 'null', 'timeout', 'no observation', 'refusal', 'cleanup failure']) {
  test('S5.1 doctor navigation / ' + outcome, async t => {
    await select(shell);
    const { BrowserRequestGate } = await load('backends/request-gate');
    const { GuardProxy } = await load('backends/guard-proxy');
    let gate;
    const closed = [];
    const page = {
      async goto(url) {
        if (outcome !== 'no observation')
          await assert.rejects(gate.authorize({ url, method: 'GET', main_document: true, type: 'Document', redirect_count: 0, body_bytes: 0 }));
        if (outcome === 'response') return { status: () => 200 };
        if (outcome === 'null') return null;
        if (outcome === 'timeout') throw Object.assign(new Error('private timeout'), { name: 'TimeoutError' });
        throw new Error('expected refusal');
      },
      async close() { closed.push('page'); },
    };
    t.mock.method(chromium, 'launch', async () => ({
      version: () => version,
      newContext: async () => ({ newPage: async () => page, close: async () => { closed.push('context'); } }),
      async close() { closed.push('browser'); if (outcome === 'cleanup failure') throw new Error('private close'); },
    }));
    for (const step of ['prepare', 'attach', 'bind', 'idle'])
      t.mock.method(BrowserRequestGate.prototype, step, async function () { gate = this; });
    t.mock.method(BrowserRequestGate.prototype, 'close', async () => { closed.push('gate'); });
    t.mock.method(GuardProxy.prototype, 'start', async function () { this.url = 'http://127.0.0.1:1'; });
    t.mock.method(GuardProxy.prototype, 'close', async () => { closed.push('proxy'); });
    const report = await sdk.capabilities(options());
    const result = report.backends.chromium, ok = outcome === 'refusal';
    assert.deepEqual(closed, ['browser', 'page', 'context', 'gate', 'proxy']);
    assert.equal(report.backends.impit.available, true);
    assert.equal(result.available, ok);
    assert.equal(result.launch_verified, ok);
    assert.equal(result.request_guard_verified, ok);
    assert.equal(result.path, ok ? await realpath(join(root, shell, 'bin')) : null);
    assert.equal(result.version, ok ? version : null);
    assert.doesNotMatch(JSON.stringify(report), /private timeout|private close/);
    if (outcome === 'cleanup failure') assert.match(result.reason, /cleanup/);
  });
}

const incompatible = { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_preflight', message: /full Chromium/ };
for (const [build, headless] of [[shell, false], [shell, true], [shell, undefined], [full, false], [full, true], ['camoufox', false]]) {
  test('S5.1 preflight ' + build + ' headless=' + headless, async () => {
    await select(build);
    const run = start(build === 'camoufox' ? 'stealth' : 'browser', headless);
    if (build === shell && headless === false) {
      await assert.rejects(run, incompatible);
      assert.deepEqual(await readdir(data), []);
    } else assert.equal((await run).at(-1).type, 'run_paused');
  });
}

test('S5.1 headed recovery rejects a shell before repairing the outputs', async t => {
  await select(full);
  const [first] = await start('browser', false);
  const retry = () => Array.fromAsync(sdk.resume(first.run_id, { ...options(), pause_signal: AbortSignal.abort() }));
  const { RunStore } = await load('storage/run-store');
  const repair = t.mock.method(RunStore.prototype, 'repairOutputs');
  const path = join(data, 'runs', first.run_id, 'events.jsonl'), saved = await readFile(path);
  await select(shell);
  await assert.rejects(retry(), incompatible);
  assert.equal(repair.mock.callCount(), 0);
  assert.deepEqual(await readFile(path), saved);
  await select(full);
  assert.equal((await retry()).at(-1).type, 'run_paused');
  assert.equal(repair.mock.callCount(), 1);
});

for (const first of ['chromium', 'impit']) test('S5.1 auto selects ' + first + ' first with a headed request', async t => {
  await select(shell);
  const { BrowserBackend } = await load('backends/browser');
  const fetch = t.mock.method(BrowserBackend.prototype, 'fetch', async () => {
    throw new sdk.CollectorError('CAPABILITY_UNAVAILABLE', 'browser_launch', 'Unexpected browser startup');
  });
  const order = first === 'chromium' ? ['chromium', 'impit'] : ['impit', 'chromium'];
  const count = site.hits.length;
  const events = await start('auto', false, { allowed_backends: order });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(events.at(-1).data.status, 'success');
  const attempts = events.filter(e => e.type === 'attempt_result').map(e => e.data);
  assert.deepEqual(attempts.map(a => a.backend), first === 'chromium' ? order : ['impit']);
  if (first === 'chromium') assert.match(attempts[0].error.message, incompatible.message);
  assert.deepEqual(site.hits.slice(count).map(h => h.url), ['/ok']);
});
