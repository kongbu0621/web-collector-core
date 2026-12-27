import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { chromium, firefox } from 'playwright';
import { camoufoxOptions, camoufoxSession, launchBrowser } from '../dist/backends/browser-launch.js';
import { BrowserResources } from '../dist/backends/browser-resources.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';
import { trustedFixture } from './tls/trusted-fixture.mjs';

const files = { backend: 'camoufox', version: 'fixture', executable: '/fixture', directory: '/fixture' };
const limit = 1_048_576;
const options = { executablePath: files.executable, headless: true, env: {}, firefoxUserPrefs: {} };
const reply = (label = '测试🌍') => Buffer.from(JSON.stringify({ options, config: { label } }));
const tick = () => new Promise(resolve => setImmediate(resolve));

function helper(t) {
  const controller = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: t.mock.fn(() => true),
  });
  const original = childProcess.spawn;
  const spawn = childProcess.spawn = t.mock.fn(() => child);
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawn = original; syncBuiltinESMExports(); });
  const launch = t.mock.method(firefox, 'launch', async () => ({ version: () => files.version, close: async () => {} }));
  const start = saved => launchBrowser(files, true, controller.signal, undefined, saved);
  const released = () => {
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) assert.equal(stream.listenerCount('error'), 0);
    assert.equal(child.stdout.listenerCount('data'), 0);
    assert.equal(child.listenerCount('close'), 0);
  };
  return { controller, child, launch, spawn, start, released };
}

for (const noisy of [false, true]) test('HTTPS setup isolates Camoufox options from CI, noisy reply ' + noisy, { timeout: 5000 }, async t => {
  const { controller, child, spawn, released } = helper(t);
  t.mock.property(process, 'env', { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', CAMOU_CONFIG_1: 'stale' });
  const result = camoufoxOptions(files, true, controller.signal);
  const env = spawn.mock.calls[0].arguments[2].env;
  assert.equal(env.CAMOUFOX_INSTALL_DIR, files.directory);
  assert.ok(!('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD' in env));
  assert.ok(!('CAMOU_CONFIG_1' in env));
  assert.equal(process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1');
  assert.equal(process.env.CAMOU_CONFIG_1, 'stale');
  if (noisy) child.stdout.write('Skipping addon download due to PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD set!\n');
  child.stdout.write(reply());
  child.emit('close', 0);
  if (noisy) await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
  else assert.deepEqual((await result).config, { label: '测试🌍' });
  released();
});

// Core regressions exercise the real listeners without requiring the external
// NSS tools. The browser suite still creates its own fresh trust database.
async function testCertificates() {
  const key = await readFile(new URL('./tls/fixture-key.pem', import.meta.url));
  const cert = await readFile(new URL('./tls/fixture-cert.pem', import.meta.url));
  return { key, cert, ca: cert.toString() };
}

test('HTTPS provisioning failure removes partially written private material', async () => {
  let root;
  await assert.rejects(trustedFixture(async dir => {
    root = dir;
    await writeFile(join(dir, 'ca.key'), 'fixture');
    throw new Error('provision failed');
  }), /provision failed/);
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

for (const failAt of [1, 2, 0]) test('HTTPS fixture owns only loopback listeners and cleans up after bind failure ' + failAt, async t => {
  const servers = [], create = https.createServer;
  const env = { ...process.env, XDG_DATA_HOME: 'previous', HOME: 'user-profile' };
  if (failAt === 2) delete env.HOME;
  delete env.SSL_CERT_FILE;
  t.mock.property(process, 'env', env);
  t.mock.method(https, 'createServer', (...args) => {
    const server = create(...args);
    servers.push(server);
    if (servers.length === failAt) t.mock.method(server, 'listen', () => {
      process.nextTick(() => server.emit('error', Object.assign(new Error('bind failed'), { code: 'EADDRINUSE' })));
      return server;
    });
    return server;
  });
  let root;
  const opening = trustedFixture(dir => { root = dir; return testCertificates(); });
  if (failAt) await assert.rejects(opening, { code: 'EADDRINUSE' });
  else {
    const site = await opening;
    try {
      assert.deepEqual(servers.map(s => s.address().address), ['127.0.0.1', '127.0.0.2']);
      assert.ok(servers.every(s => s.address().port === Number(new URL(site.base).port)));
      assert.equal(process.env.XDG_DATA_HOME, join(root, 'xdg'));
      if (process.platform === 'linux') assert.equal(process.env.HOME, root);
      assert.equal(process.env.SSL_CERT_FILE, join(root, 'ca.pem'));
    } finally {
      await Promise.all([site.close(), site.close()]);
    }
  }
  assert.equal(servers.length, failAt || 2);
  assert.ok(servers.every(server => !server.listening));
  assert.equal(process.env.XDG_DATA_HOME, 'previous');
  if (failAt === 2) assert.ok(!Object.hasOwn(process.env, 'HOME'));
  else assert.equal(process.env.HOME, 'user-profile');
  assert.ok(!Object.hasOwn(process.env, 'SSL_CERT_FILE'));
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('HTTPS teardown closes its fixture even when the evidence file cannot be written', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'https-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.property(process, 'env', { ...process.env, COLLECTOR_TEST_BROWSER_MANIFEST: 'fixture',
    COLLECTOR_HTTPS_EVIDENCE: join(dir, 'missing', 'proof.json') });
  // Exercise the actual hooks without registering browser cases in the core suite.
  const suite = new URL('./browser/https-policy.test.mjs?teardown-check', import.meta.url).href;
  const stub = 'data:text/javascript,' + encodeURIComponent(`
    export let setup, teardown, closes = 0;
    export const before = fn => setup = fn, after = fn => teardown = fn, test = () => {};
    export const browserFiles = async () => ({}), camoufoxOptions = async () => ({config:{}});
    export const trustedFixture = async () => ({ close: async () => { closes++; } });
  `);
  const replaced = ['node:test', '../tls/trusted-fixture.mjs', '../../dist/backends/browser-files.js',
    '../../dist/backends/browser-launch.js'];
  const hooks = registerHooks({ resolve(name, context, next) {
    if (context.parentURL === suite && replaced.includes(name)) return { shortCircuit: true, url: stub };
    return next(name, context);
  } });
  try { await import(suite); } finally { hooks.deregister(); }
  const fixture = await import(stub);
  await fixture.setup(t);
  await assert.rejects(fixture.teardown(), { code: 'ENOENT' });
  assert.equal(fixture.closes, 1);
});

for (const elapsed of [14999, 15000, 15001]) test('Camoufox worker closes before overdue timers run at ' + elapsed + ' ms', async t => {
  const { child, launch, start, released } = helper(t);
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const result = start();
  child.stdout.write(reply());
  now += elapsed;
  child.emit('close', 0);
  if (elapsed < 15000) await result;
  else await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
  assert.equal(launch.mock.callCount(), Number(elapsed < 15000));
  assert.equal(child.kill.mock.callCount(), 0);
  released();
});

test('RF2b preserves UTF-8 across every byte boundary and waits for close before launching', async t => {
  const { child, launch, start, released } = helper(t);
  const result = start();
  for (const byte of reply()) child.stdout.write(Buffer.of(byte));
  await tick();
  assert.equal(launch.mock.callCount(), 0);
  child.emit('close', 0);
  assert.deepEqual((await result).config, { label: '测试🌍' });
  assert.equal(launch.mock.callCount(), 1);
  released();
});

async function rejectSavedSessions(t, backend, states) {
  const root = await mkdtemp(join(tmpdir(), 'browser-restore-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = validateConfig(source({ mode: backend === 'chromium' ? 'browser' : 'stealth', session_ref: 'restore' }));
  const path = join(root, 'sessions', config.source_id, backend, config.session_ref, 'state.json');
  const store = new SessionStore();
  const open = () => store.open(root, config, backend, files.version);
  const gate = { prepare() {}, unbind() {}, close() {} };
  const proxy = { start: t.mock.fn(() => { throw new Error('unexpected proxy'); }), close() {} };
  for (const state of states) {
    await open();
    try { store.state = state; await store.save(); } finally { await store.close(); }
    const before = await readFile(path);
    const generation = new BrowserResources(config, { ...files, backend }, gate, proxy, new SessionStore(), root);
    try {
      await assert.rejects(generation.start(t.signal), error => {
        assert.equal(error.code, 'STORAGE_ERROR');
        assert.equal(error.stage, 'session');
        assert.doesNotMatch(error.message, /private-fixture/);
        return true;
      });
      assert.equal(proxy.start.mock.callCount(), 0);
      assert.deepEqual(await readFile(path), before);
      await open(); // Failed startup must have already dropped the session lock.
      await store.close();
    } finally { await generation.close(); }
  }
}

test('Camoufox rejects incomplete private sessions before starting the proxy and releases the writer', async t => {
  const fingerprint = { label: 'private-fixture' }, prefs = { enabled: true };
  const browser_state = { cookies: [], origins: [] };
  await rejectSavedSessions(t, 'camoufox', [
    { browser_state }, { prefs }, { browser_state, prefs }, { browser_state, config: fingerprint },
    { browser_state, prefs, config: null }, { browser_state, prefs, config: [] },
    { browser_state, prefs, config: {} }, { browser_state, config: fingerprint, prefs: {} },
    { browser_state, config: fingerprint, prefs: { invalid: {} } },
  ]);
});

test('Camoufox rejects saved preferences that conflict with the actual launch settings', async t => {
  // Derive every enforced preference from an ordinary launch with no upstream preferences.
  const { child, start, released } = helper(t);
  const result = start();
  child.stdout.write(reply());
  child.emit('close', 0);
  const { config, prefs } = await result;
  released();
  assert.equal(prefs['browser.cache.disk.enable'], false);
  assert.equal(prefs['network.trr.mode'], 5);
  assert.equal(prefs['network.proxy.no_proxies_on'], '');
  const browser_state = { cookies: [{ name: 'a', value: 'private-fixture', domain: '127.0.0.1', path: '/' }], origins: [] };
  await rejectSavedSessions(t, 'camoufox', Object.entries(prefs).map(([key, value]) => ({
    config, browser_state, prefs: { ...prefs, [key]: typeof value === 'boolean' ? !value :
      typeof value === 'number' ? value + 1 : 'private-fixture' },
  })));
});

test('Camoufox checks the saved request byte limit before starting the proxy', async t => {
  const state = { config: { label: '界🌍' }, prefs: { enabled: true }, browser_state: { cookies: [], origins: [] } };
  const request = () => JSON.stringify({ executable: files.executable, headless: true, config: state.config, prefs: state.prefs });
  state.config.label += 'a'.repeat(limit - Buffer.byteLength(request()));
  assert.equal(Buffer.byteLength(request()), limit);
  assert.deepEqual(camoufoxSession(state, files, true), { config: state.config, prefs: state.prefs });
  // "false" occupies one more byte than "true".
  assert.throws(() => camoufoxSession(state, files, false), { code: 'STORAGE_ERROR', stage: 'session' });
  state.config.label += 'x';
  await rejectSavedSessions(t, 'camoufox', [state, { config: { label: '界'.repeat(350000) } }]);
});

test('Camoufox rejects a generated session whose effective preferences overflow the next reply', async t => {
  const { child, launch, start, released } = helper(t);
  const result = start({});
  const bytes = reply('界' + 'a'.repeat(limit - reply('界').length));
  child.stdout.write(bytes);
  child.emit('close', 0);
  await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
  assert.equal(launch.mock.callCount(), 0);
  released();
});

test('RF2b Chromium rejects rewritten cookie scopes before starting the proxy', async t => {
  const base = { name: 'session', value: 'private-fixture', domain: '127.0.0.1', path: '/' };
  const invalid = [
    ...['127.1', '.127.0.0.1', '127.0.0.1:80', '127.0.0.1/path', 'EXAMPLE.test', 'é.example',
      '.localhost', '.co.uk', '.github.io', '..example.test', '.[::1]'].map(domain => ({ domain })),
    ...['/a/../', '/%2e%2e/', '/a b', '/a?b', '/a#b', '/a|b', '/a\\b', '/é', '/a;b'].map(path => ({ path })),
    ...['https://127.0.0.1:8443', 'https://sub.example.test', 'https://sub.example.co.uk',
      'https://b.a.github.io', 'https://a..test'].map(partitionKey => ({ secure: true, partitionKey })),
    { partitionKey: 'https://example.test' }, { partitionKey: 'https://example.test', secure: false },
  ];
  await rejectSavedSessions(t, 'chromium', invalid.map(fields => ({
    browser_state: { cookies: [{ ...base, ...fields }], origins: [] },
  })));
});

for (const backend of ['chromium', 'camoufox']) {
  test('RF2b cookie restore rejects ambiguous data before proxy startup: ' + backend, async t => {
    const profile = backend === 'camoufox' ? { config: { label: 'private-fixture' }, prefs: { enabled: false } } : {};
    const cookie = { name: 'session', value: 'private-fixture', domain: '127.0.0.1', path: '/' };
    const partitioned = { ...cookie, secure: true, partitionKey: 'https://example.test' };
    const bad = [
      [cookie, cookie],
      [cookie, { ...cookie, value: 'changed', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' }],
      [{ ...cookie, _crHasCrossSiteAncestor: false }],
      ...['', 'invalid', 'file:///tmp/', 'https://example.test/', 'https://example.test:443',
        'https://example.test/private-fixture'].map(partitionKey => [{ ...partitioned, partitionKey }]),
      ...(backend === 'camoufox' ? [[partitioned], [{ ...partitioned, _crHasCrossSiteAncestor: true }]] : [
        [partitioned, { ...partitioned, _crHasCrossSiteAncestor: true }],
        [partitioned, { ...partitioned, value: 'changed' }],
      ]),
    ];
    await rejectSavedSessions(t, backend, bad.map(cookies => ({ ...profile, browser_state: { cookies, origins: [] } })));
  });

  test('Reject malformed stored browser data before proxy startup: ' + backend, async t => {
    const profile = backend === 'camoufox' ? { config: { label: 'private-fixture' }, prefs: { enabled: false } } : {};
    const cookie = { name: 'a', value: 'private-fixture', domain: '127.0.0.1', path: '/' };
    const item = { name: '', value: 'private-fixture' };
    const site = { origin: 'https://127.0.0.1', localStorage: [item] };
    const bad = [
      null, false, 0, '', '/private-fixture.json', [], {}, { cookies: [] }, { origins: [] },
      { cookies: {}, origins: [] }, { cookies: [], origins: null }, { cookies: [], origins: [], extra: 1 },
      ...[null, {}, { ...cookie, name: false }, { ...cookie, value: null }, { ...cookie, path: '' },
        { ...cookie, domain: '' }, { ...cookie, secure: 1 }, { ...cookie, expires: -2 }, { ...cookie, sameSite: 'other' },
      ].map(entry => ({ cookies: [entry], origins: [] })),
      ...[null, {}, { ...site, localStorage: null }, { ...site, localStorage: [{ name: 'k' }] },
        { ...site, localStorage: [item, { ...item, value: 'changed' }] },
        ...['malformed', 'file:///tmp/', 'https://127.0.0.2', site.origin + '/', site.origin + '/private-fixture',
          'https://127.0.0.1:443'].map(origin => ({ ...site, origin })),
      ].map(entry => ({ cookies: [], origins: [entry] })),
      { cookies: [], origins: [site, site] },
    ];
    await rejectSavedSessions(t, backend, [profile, ...bad.map(browser_state => ({ ...profile, browser_state }))]);
  });

  test('Restore cookies and scoped localStorage without rewriting their values: ' + backend, async t => {
    const root = await mkdtemp(join(tmpdir(), 'browser-storage-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stealth = backend === 'camoufox';
    const config = validateConfig(source({ mode: stealth ? 'stealth' : 'browser', session_ref: 'valid',
      resource_hosts: ['assets.example.test'] }));
    const cookie = { name: 'session', value: 'private-fixture', domain: '127.0.0.1', path: '/',
      httpOnly: true, secure: true, expires: -1, sameSite: 'Lax' };
    const state = {
      cookies: [cookie, { ...cookie, path: '/second', value: '', expires: 1900000000.5,
        ...(!stealth && { partitionKey: 'https://example.test', _crHasCrossSiteAncestor: false }) },
        ...(stealth ? [] : [{ ...cookie, partitionKey: 'https://example.test', _crHasCrossSiteAncestor: false },
          { ...cookie, partitionKey: 'https://example.test', _crHasCrossSiteAncestor: true },
          { ...cookie, partitionKey: 'https://other.test' }])],
      origins: [
        { origin: 'https://127.0.0.1:8443', localStorage: [{ name: '', value: '🌍' }] },
        { origin: 'https://assets.example.test', localStorage: [{ name: '', value: '' }] },
      ],
    };
    const store = new SessionStore();
    const profile = { config: { label: 'restored' }, prefs: { enabled: false } };
    await store.open(root, config, backend, files.version);
    try {
      store.state = { ...(stealth && profile), browser_state: state };
      await store.save();
    } finally { await store.close(); }
    const context = Object.assign(new EventEmitter(), { isClosed: () => false, routeWebSocket() {}, close() {} });
    const newContext = t.mock.fn(async () => context);
    const launch = async () => ({ version: () => files.version, isConnected: () => true, newContext, close() {} });
    if (stealth) {
      const worker = helper(t);
      worker.launch.mock.mockImplementation(launch);
      worker.child.stdin.once('data', input => {
        assert.ok(!input.toString().includes('private-fixture'));
        worker.child.stdout.write(JSON.stringify({ config: profile.config, options: { ...options, firefoxUserPrefs: profile.prefs } }));
        worker.child.emit('close', 0);
      });
    } else t.mock.method(chromium, 'launch', launch);
    const gate = { prepare() {}, attach() {}, unbind() {}, close() {} };
    const proxy = { start() {}, url: 'http://127.0.0.1:1', close() {} };
    const generation = new BrowserResources(config, { ...files, backend }, gate, proxy, store, root);
    try {
      await generation.start(t.signal);
      assert.deepEqual(newContext.mock.calls[0].arguments[0].storageState, state);
    } finally { assert.deepEqual(await generation.close(), []); }
  });
}

for (const kind of ['reordered', 'changed config', 'changed prefs', 'missing prefs', 'certificate seed']) {
  test('Camoufox matches the reply to the serialized session: ' + kind, async t => {
    const { child, launch, start, released } = helper(t);
    const seed = kind === 'certificate seed';
    const config = seed ? { certificates: ['test'] } : { label: 'private-fixture', nested: [1, '🌍'] };
    const prefs = { enabled: false, count: 0, text: '' };
    const saved = structuredClone(seed ? { config } : { config, prefs });
    const result = start(saved);
    // Neither a caller mutation nor an equivalent change in key order is a changed reply.
    saved.config.label = 'other';
    if (saved.prefs) saved.prefs.count = 1;
    const returned = seed ? config : { nested: config.nested, label: config.label };
    const generated = { ...options, firefoxUserPrefs: { text: '', count: 0, enabled: false } };
    if (kind === 'changed config') returned.label = 'other';
    if (kind === 'changed prefs') generated.firefoxUserPrefs.count = 1;
    if (kind === 'missing prefs') delete generated.firefoxUserPrefs;
    child.stdout.write(JSON.stringify({ options: generated, config: returned }));
    child.emit('close', 0);
    if (seed || kind === 'reordered') {
      const restored = await result;
      assert.deepEqual(restored.config, config);
      for (const [key, value] of Object.entries(prefs)) assert.equal(restored.prefs[key], value);
      assert.equal(launch.mock.callCount(), 1);
    } else {
      await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
      assert.equal(launch.mock.callCount(), 0);
    }
    released();
  });
}

for (const kind of ['fresh', 'saved', 'guard', 'addon path']) {
  test('Camoufox config survives the child environment boundary: ' + kind, async t => {
    const { child, controller, launch, released } = helper(t);
    const width = kind === 'fresh' ? 32767 : 2047;
    const prefix = kind === 'addon path' ? '{"addons":["' : '{"label":"';
    const value = 'a'.repeat(width - prefix.length - 1) + '🌍中文' + 'b'.repeat(2045) + '🍎';
    const config = kind === 'addon path' ? { addons: [] } : { label: value };
    const addon = kind === 'addon path' ? value : kind === 'guard' ? '/temporary/guard' : undefined;
    const saved = kind === 'saved' ? { config } : undefined;
    const env = { FONTCONFIG_PATH: '/fixture/fonts' };
    const text = JSON.stringify(config);
    // Model upstream slices, which are JavaScript strings carried in a JSON reply.
    for (let i = 0; i < text.length; i += width) env['CAMOU_CONFIG_' + (i / width + 1)] = text.slice(i, i + width);
    t.mock.property(process, 'env', { ...process.env, CAMOU_CONFIG_900: 'stale' });
    const result = launchBrowser(files, true, controller.signal, undefined, saved, addon);
    child.stdout.write(JSON.stringify({ options: { ...options, env }, config }));
    child.emit('close', 0);
    assert.deepEqual((await result).config, config);
    const actual = launch.mock.calls[0].arguments[0].env;
    assert.equal(actual.FONTCONFIG_PATH, env.FONTCONFIG_PATH);
    assert.equal(process.env.CAMOU_CONFIG_900, 'stale');
    const chunks = Object.fromEntries(Object.entries(actual).filter(([k]) => k.startsWith('CAMOU_CONFIG_')));
    assert.ok(!('CAMOU_CONFIG_900' in chunks));
    // Joining in memory hides split surrogate pairs. Each environment value
    // crosses the OS boundary independently before the browser reads it.
    const read = childProcess.spawnSync(process.execPath, ['-e', `
      let text = '';
      for (let i = 1; process.env['CAMOU_CONFIG_' + i]; i++) text += process.env['CAMOU_CONFIG_' + i];
      process.stdout.write(text);
    `], { env: chunks, encoding: 'utf8', timeout: 5000 });
    assert.ifError(read.error);
    assert.equal(read.status, 0, read.stderr);
    const expected = JSON.stringify(addon ? { ...config, addons: [addon] } : config);
    assert.ok(read.stdout === expected, 'Browser received a changed configuration');
    assert.deepEqual(Object.keys(chunks), Object.keys(chunks).map((_, i) => 'CAMOU_CONFIG_' + (i + 1)));
    assert.ok(Object.values(chunks).every(chunk => chunk.length > 0 && chunk.length <= 2047 && chunk.isWellFormed()));
    released();
  });
}

for (const elapsed of [14999, 15000, 15001, 'cancelled']) test('Camoufox reply validation completes at ' + elapsed, async t => {
  const { child, controller, released } = helper(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const decode = TextDecoder.prototype.decode;
  t.mock.method(TextDecoder.prototype, 'decode', function (...args) {
    const result = decode.apply(this, args);
    if (elapsed === 'cancelled') controller.abort();
    else now = elapsed;
    return result;
  });
  const result = camoufoxOptions(files, true, controller.signal);
  child.stdout.write(reply());
  now = 14999;
  child.emit('close', 0);
  if (elapsed === 'cancelled') await assert.rejects(result, { code: 'CANCELLED' });
  else if (elapsed < 15000) assert.equal((await result).config.label, '测试🌍');
  else await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
  assert.equal(child.kill.mock.callCount(), 0);
  released();
});

test('Camoufox cancellation closes inherited pipes after worker exit and still joins close', async t => {
  const { controller, child, launch, start, released } = helper(t);
  let settled = false;
  const result = start().finally(() => { settled = true; });
  child.stdout.write(reply());
  child.exitCode = 0;
  child.emit('exit', 0, null);
  controller.abort();
  await tick();
  const interrupted = [child.stdin, child.stdout, child.stderr].map(pipe => pipe.destroyed);
  const early = settled;
  child.emit('close', 0);
  await assert.rejects(result, { code: 'CANCELLED' });
  assert.equal(early, false);
  assert.deepEqual(interrupted, [true, true, true]);
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(launch.mock.callCount(), 0);
  released();
});

test('Camoufox pipe cleanup failure preserves cancellation and still releases the other pipes and process', async t => {
  const { controller, child, start, released } = helper(t);
  child.stdout.destroy = () => { throw new Error('private pipe failure'); };
  const result = start();
  controller.abort();
  child.emit('close', null, 'SIGKILL');
  await assert.rejects(result, error => {
    assert.equal(error.code, 'CANCELLED');
    assert.ok(error.cause instanceof AggregateError);
    assert.doesNotMatch(error.message, /private pipe/);
    return true;
  });
  assert.equal(child.stdin.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.kill.mock.callCount(), 1);
  released();
});

test('Camoufox worker startup can exhaust its deadline before the stdin write', async t => {
  const { child, spawn, start, launch, released } = helper(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  spawn.mock.mockImplementation(() => { now = 15000; return child; });
  const result = start();
  await tick();
  const killed = child.kill.mock.callCount();
  child.emit('close', 0);
  await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
  assert.equal(killed, 1);
  assert.equal(child.stdin.writableEnded, false);
  assert.equal(launch.mock.callCount(), 0);
  released();
});

for (const extra of [0, 1]) test('RF2b output byte boundary + ' + extra, async t => {
  const { child, launch, start, released } = helper(t);
  const result = start();
  const data = reply('界' + 'a'.repeat(limit + extra - reply('界').length));
  child.stdout.write(data.subarray(0, limit));
  if (extra) child.stdout.write(data.subarray(limit));
  child.emit('close', 0);
  if (extra) await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
  else assert.equal((await result).config.label[0], '界');
  assert.equal(launch.mock.callCount(), 1 - extra);
  assert.equal(child.kill.mock.callCount(), extra);
  released();
});

for (const scenario of ['signal', 'nonzero', 'deadline', 'process', 'stdin', 'stdout', 'stderr', 'abort after output']) {
  test('RF2b a complete reply cannot mask ' + scenario, async t => {
    const { child, controller, launch, start, released } = helper(t);
    if (scenario === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
    let settled = false;
    const result = start().finally(() => { settled = true; });
    child.stdout.write(reply());
    if (scenario === 'deadline') t.mock.timers.tick(15_000);
    if (scenario === 'abort after output') controller.abort(new CollectorError('PAUSED', 'runtime', 'pause'));
    if (scenario === 'process') {
      child.pid = 1234; // A running worker, distinct from a failed spawn.
      child.emit('error', new Error('fixture'));
    }
    if (['stdin', 'stdout', 'stderr'].includes(scenario)) child[scenario].emit('error', new Error('fixture'));
    await tick();
    assert.equal(settled, false);
    const interrupted = [child.stdin, child.stdout, child.stderr].map(pipe => pipe.destroyed);
    if (scenario === 'signal') child.emit('close', null, 'SIGTERM');
    else child.emit('close', scenario === 'nonzero' ? 1 : 0);
    await assert.rejects(result, scenario === 'abort after output' ? { code: 'PAUSED' }
      : { code: 'CAPABILITY_UNAVAILABLE', stage: 'browser_launch' });
    assert.equal(launch.mock.callCount(), 0);
    if (!['signal', 'nonzero'].includes(scenario)) {
      assert.deepEqual(interrupted, [true, true, true]);
      assert.equal(child.kill.mock.callCount(), 1);
    }
    released();
  });
}

const invalid = reply('X');
invalid[invalid.indexOf('X')] = 0xff;
const validConfig = { label: 'private-fixture' };
for (const [name, value] of Object.entries({
  truncated: '{"fixture-private":', utf8: invalid, null: 'null', missing: { options },
  duplicate: reply().toString().replace('"headless":true', '"headless":false,"headless":true'),
  alias: reply().toString().replace('"config":', '"confi\\u0067":null,"config":'),
  config: { options, config: [] }, 'empty config': { options, config: {} },
  options: { options: [], config: validConfig },
  env: { options: { ...options, env: null }, config: validConfig },
  'env value': { options: { ...options, env: { FONTCONFIG_PATH: 3 } }, config: validConfig },
  prefs: { options: { ...options, firefoxUserPrefs: [] }, config: validConfig },
  'pref value': { options: { ...options, firefoxUserPrefs: { enabled: null } }, config: validConfig },
  executable: { options: { ...options, executablePath: '/other' }, config: validConfig },
  headless: { options: { ...options, headless: false }, config: validConfig },
})) test('RF2b rejects invalid configuration before launch: ' + name, async t => {
  const { child, launch, start, released } = helper(t);
  const result = start();
  child.stdout.write(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  child.emit('close', 0);
  await assert.rejects(result, error => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(error.stage, 'browser_launch');
    assert.doesNotMatch(error.message, /fixture-private/);
    return true;
  });
  assert.equal(launch.mock.callCount(), 0);
  released();
});

test('RF2b bounds serialized input before opening pipes', async t => {
  const { child, spawn, start } = helper(t);
  const result = start({ config: { label: '界'.repeat(350_000) } });
  child.emit('close', 1);
  await assert.rejects(result, { code: 'CAPABILITY_UNAVAILABLE' });
  assert.equal(spawn.mock.callCount(), 0);
});

test('RF2b cancellation inside spawn skips the write and joins the helper', async t => {
  const { controller, child, spawn, start, released } = helper(t);
  spawn.mock.mockImplementation(() => { controller.abort(); return child; });
  const result = start();
  await tick();
  child.emit('close', 0);
  await assert.rejects(result, { code: 'CANCELLED' });
  assert.equal(child.stdin.writableEnded, false);
  assert.equal(child.kill.mock.callCount(), 1);
  released();
});

for (const scenario of ['partial setup', 'kill throws']) test('RF2b launch rollback: ' + scenario, async t => {
  const { child, start, released } = helper(t);
  if (scenario === 'partial setup') child.stderr.resume = () => { throw new Error('setup'); };
  else {
    child.stdin.end = () => { throw new Error('write'); };
    child.kill.mock.mockImplementation(() => { throw new Error('kill'); });
  }
  let settled = false;
  const outcome = start().catch(error => { settled = true; return error; });
  await tick();
  const early = settled;
  child.emit('close', 1);
  assert.equal((await outcome).code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(early, false);
  assert.equal(child.kill.mock.callCount(), 1);
  released();
});

for (const storage of [false, true]) test('RF2b cancellation inside version, storage failure ' + storage, async t => {
  const controller = new AbortController();
  const close = t.mock.fn(async () => {});
  t.mock.method(chromium, 'launch', async () => ({
    close, version() {
      controller.abort();
      if (storage) throw new CollectorError('STORAGE_ERROR', 'session', 'fixture');
      return files.version;
    },
  }));
  await assert.rejects(launchBrowser({ ...files, backend: 'chromium' }, true, controller.signal),
    { code: storage ? 'STORAGE_ERROR' : 'CANCELLED' });
  assert.equal(close.mock.callCount(), 1);
});

// Run the compiled worker in isolation. Only replace the third-party generator
// and the input chunks so the test does not require a browser installation.
test('Camoufox worker rejoins numbered fragments and preserves saved preferences', () => {
  const config = { label: '界🌍', number: 1 };
  const parts = JSON.stringify(config).split('').map((part, i) => ['CAMOU_CONFIG_' + (i + 1), part]);
  const env = Object.fromEntries(parts.reverse());
  const worker = new URL('../dist/backends/camoufox-options-worker.js', import.meta.url);
  const run = (fragments, saved = {}) => {
    const generator = `export async function launchOptions(input) {
      input.config.extra = true;
      input.firefox_user_prefs.extra = true;
      return { env: { FONTCONFIG_PATH: '/fonts', ...${JSON.stringify(fragments)} }, firefoxUserPrefs: input.firefox_user_prefs };
    }`;
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({ resolve(name, context, next) {
        if (name !== 'camoufox-js') return next(name, context);
        return { shortCircuit: true, url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(generator))} };
      } });
      await import(${JSON.stringify(worker.href)});
    `;
    const child = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', script],
      { input: JSON.stringify(saved), encoding: 'utf8', timeout: 5000 });
    assert.ifError(child.error);
    return child;
  };
  const fresh = run(env);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.stdout), { config, options: { env: { FONTCONFIG_PATH: '/fonts' }, firefoxUserPrefs: { extra: true } } });
  const saved = { config: { label: 'saved🌍' }, prefs: { private: true } };
  const restored = run(env, saved);
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(JSON.parse(restored.stdout), { config: saved.config, options: { env: { FONTCONFIG_PATH: '/fonts' }, firefoxUserPrefs: saved.prefs } });

  for (const invalid of [
    {}, { CAMOU_CONFIG_0: '{}' }, { CAMOU_CONFIG_01: '{}' }, { CAMOU_CONFIG_1: '{', CAMOU_CONFIG_3: '}' },
    { CAMOU_CONFIG_1: '{"label":"a","label":"b"}' }, { CAMOU_CONFIG_1: '{"label":"a","lab\\u0065l":"b"}' },
    ...['', null, 5].map(part => ({ CAMOU_CONFIG_1: '{"number":1', CAMOU_CONFIG_2: part, CAMOU_CONFIG_3: '}' })),
  ]) {
    const bad = run(invalid);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.equal(bad.stderr.trim(), 'Camoufox local configuration failed.');
  }
});

for (const extra of [0, 1]) test('RF2b worker input byte boundary + ' + extra, () => {
  const worker = new URL('../dist/backends/camoufox-options-worker.js', import.meta.url);
  const script = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (name !== 'camoufox-js') return next(name, context);
      return { shortCircuit: true, url: 'data:text/javascript,export const launchOptions = async () => ({env:{}})' };
    } });
    const input = n => Buffer.from(JSON.stringify({ config: { label: '界', pad: 'x'.repeat(n) } }));
    const bytes = input(${limit + extra} - input(0).length);
    const split = bytes.indexOf('界') + ${extra ? 0 : 1};
    Object.defineProperty(process, 'stdin', { value: [bytes.subarray(0, split), bytes.subarray(split)] });
    await import(${JSON.stringify(worker.href)});
  `;
  const result = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', maxBuffer: 4 * limit, timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.status, extra, result.stderr);
  if (extra) assert.equal(result.stdout.length, 0);
  else assert.equal(JSON.parse(result.stdout).config.label, '界');
});

test('Camoufox worker ignores Windows aliases for inherited configuration and install settings', async t => {
  const { controller, child, spawn, released } = helper(t);
  const parent = { Playwright_Skip_Browser_Download: '1', camoufox_install_dir: 'previous',
    camou_config_1: 'old', Camou_Config_9: 'tail', CAMOU_CONFIG: 'keep', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD_OTHER: 'keep' };
  t.mock.property(process, 'platform', 'win32');
  t.mock.property(process, 'env', { ...parent });
  const pending = camoufoxOptions(files, true, controller.signal);
  child.stdout.write(reply());
  child.emit('close', 0);
  await pending;
  assert.deepEqual(spawn.mock.calls[0].arguments[2].env, {
    CAMOUFOX_INSTALL_DIR: files.directory, CAMOU_CONFIG: 'keep', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD_OTHER: 'keep',
  });
  assert.deepEqual(process.env, parent);
  released();
});

for (const platform of ['win32', 'linux']) test('Camoufox configuration slices follow environment casing on ' + platform, async t => {
  const { child, launch, spawn, start, released } = helper(t);
  const parent = { CAMOU_CONFIG_1: 'old', camou_config_2: 'old tail', Camou_Config_3: 'old tail',
    X_CAMOU_CONFIG_1: 'keep', playwright_skip_browser_download: '1', camoufox_install_dir: 'old directory' };
  t.mock.property(process, 'platform', platform);
  t.mock.property(process, 'env', { ...parent });
  const config = { label: '恢复🌍' };
  const pending = start({ config });
  const env = { CAMOU_CONFIG_4: 'old', cAmOu_cOnFiG_5: 'old tail', FONTCONFIG_PATH: '/fixture/fonts' };
  child.stdout.write(JSON.stringify({ options: { ...options, env }, config }));
  child.emit('close', 0);
  assert.deepEqual((await pending).config, config);
  const actual = launch.mock.calls[0].arguments[0].env;
  const worker = spawn.mock.calls[0].arguments[2].env;
  assert.equal(actual.CAMOU_CONFIG_1, JSON.stringify(config));
  assert.ok(!Object.hasOwn(actual, 'CAMOU_CONFIG_4'));
  for (const key of ['camou_config_2', 'Camou_Config_3', 'cAmOu_cOnFiG_5'])
    assert.equal(actual[key], platform === 'win32' ? undefined : 'old tail');
  for (const key of ['camou_config_2', 'Camou_Config_3', 'playwright_skip_browser_download', 'camoufox_install_dir'])
    assert.equal(worker[key], platform === 'win32' ? undefined : parent[key]);
  assert.equal(actual.FONTCONFIG_PATH, env.FONTCONFIG_PATH);
  assert.equal(actual.X_CAMOU_CONFIG_1, 'keep');
  assert.deepEqual(process.env, parent);
  released();
});
