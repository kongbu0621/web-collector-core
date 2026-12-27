import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, validateConfig } from '../../dist/index.js';
import { BrowserBackend } from '../../dist/backends/browser.js';
import { browserFiles } from '../../dist/backends/browser-files.js';
import { ImpitBackend } from '../../dist/backends/impit.js';
import { fixture, source } from '../fixture.mjs';

const browser_manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(browser_manifest);
for (const mode of ['browser', 'stealth']) test(mode + ' captures validated DOM and actual viewport before page release', async t => {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'local-capture-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ mode, browser: { wait_selector: 'h1' }, limits: { min_interval_ms: 0, run_timeout_ms: 60000 },
    evidence: { raw: true, screenshot: true, max_files: 2, max_bytes: 8000000, retain_seconds: 3600 } });
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/dynamic'] },
    { data_dir, source: config, browser_manifest }));
  assert.equal(events.at(-1).data.status, 'success');
  const { files, omitted } = events.find(e => e.type === 'page_result').data.evidence;
  assert.equal(files.length, 2);
  assert.deepEqual(omitted, []);
  for (const file of files) {
    const bytes = await readFile(join(data_dir, file.path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    if (file.kind === 'png') assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    else assert.match(bytes.toString(), /<div id="app"><h1>Rendered by JavaScript<\/h1>/);
  }
});

for (const mode of ['browser', 'stealth']) test(mode + ' login invalidation clears cookies and domain storage before same-run reuse', async t => {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'expire-login-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ mode, session_ref: 'local', session_clear_on_auth_failure: true,
    browser: { auth_selector: '#login' }, limits: { min_interval_ms: 0, run_timeout_ms: 90000 } });
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture',
    seed_urls: ['/set-session', '/login', '/read-session'].map(p => site.base + p) }, { data_dir, source: config, browser_manifest }));
  assert.deepEqual(events.filter(e => e.type === 'record_committed').map(e => e.data.payload.title), ['Saved', 'cookie:no/storage:none']);
  assert.equal(events.at(-1).data.errors.AUTH_REQUIRED, 1);
});

async function openSession(resources, mode, backend, signal) {
  const site = resources.adopt(await fixture(), value => value.close());
  const root = resources.adopt(await mkdtemp(join(tmpdir(), 'session-reopen-')),
    dir => rm(dir, { recursive: true, force: true }));
  const config = validateConfig(source({ mode, session_ref: 'snapshot', respect_robots_txt: false,
    limits: { min_interval_ms: 0, browser_timeout_ms: 30000, run_timeout_ms: 90000 } }));
  const files = await browserFiles(browser_manifest, backend);
  const policy = resources.adopt(new ImpitBackend(config), value => value.close());
  await policy.start();
  const create = () => resources.adopt(new BrowserBackend(config, files, policy, root), value => value.close());
  const first = create();
  await first.fetch(site.base + '/set-session', signal);
  const path = join(root, 'sessions', config.source_id, backend, config.session_ref, 'state.json');
  return { site, create, first, path };
}

test('Chromium refuses a cookie path that would widen on session restore', { timeout: 90000 }, async t => {
  await using resources = new AsyncDisposableStack();
  const { site, create, first, path } = await openSession(resources, 'browser', 'chromium', t.signal);
  const previous = first.session.state, bytes = await readFile(path);
  // Set-Cookie stores this path literally. CDP would restore both entries at /.
  const server = resources.use(http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': [
      'scope_test=root; Path=/', 'scope_test=private; Path=/private/../',
    ] }).end('<h1>Fixture</h1>');
  }));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const context = first.generation.context;
  await assert.rejects(first.fetch('http://127.0.0.1:' + server.address().port + '/', t.signal),
    { code: 'STORAGE_ERROR', stage: 'session' });
  const paths = (await context.cookies()).filter(cookie => cookie.name === 'scope_test').map(cookie => cookie.path);
  assert.deepEqual(paths.sort(), ['/', '/private/../']);
  assert.equal(first.session.state, previous);
  await first.close();
  assert.deepEqual(await readFile(path), bytes);
  const result = await create().fetch(site.base + '/read-session', t.signal);
  assert.ok(result.text.includes('cookie:yes/storage:saved'));
  assert.ok(!(await readFile(path, 'utf8')).includes('scope_test'));
});

for (const [mode, backend] of [['browser', 'chromium'], ['stealth', 'camoufox']]) {
  test(mode + ' rejects invalid session capture and reopens the last good snapshot', { timeout: 90000 }, async t => {
    await using resources = new AsyncDisposableStack();
    const { site, create, first, path } = await openSession(resources, mode, backend, t.signal);
    const bytes = await readFile(path), previous = first.session.state.browser_state;

    // Corrupt only the cookie reply, after the real browser has returned it.
    const context = first.generation.context, read = context.cookies.bind(context);
    let injected = false;
    context.cookies = async (...args) => (await read(...args)).map(cookie => {
      if (cookie.name !== 'fixture_session') return cookie;
      injected = true;
      return { ...cookie, value: null };
    });
    await assert.rejects(first.fetch(site.base + '/ok', t.signal), { code: 'STORAGE_ERROR', stage: 'session' });
    assert.ok(injected);
    assert.ok(previous === first.session.state.browser_state);
    await first.close();
    assert.ok(bytes.equals(await readFile(path)));

    const second = create();
    const result = await second.fetch(site.base + '/read-session', t.signal);
    assert.ok(second.session.restoredFromDisk);
    assert.ok(result.text.includes('cookie:yes/storage:saved'));
  });

  test(mode + ' preserves distinct cookie scopes and rejects a conflicting snapshot', { timeout: 90000 }, async t => {
    await using resources = new AsyncDisposableStack();
    const { site, create, first, path } = await openSession(resources, mode, backend, t.signal);
    const context = first.generation.context;
    const base = { name: 'scope_test', domain: '127.0.0.1', path: '/', value: 'root' };
    const cookies = [base, { ...base, path: '/other', value: 'other' }];
    if (backend === 'chromium') {
      for (const host of ['127.0.0.1', '127.0.0.2']) {
        cookies.push({ ...base, secure: true, sameSite: 'None', partitionKey: 'https://' + host, value: host });
      }
    }
    // The native store replaces an existing identity, even if its value differs.
    await context.addCookies([{ ...base, value: 'old' }]);
    await context.addCookies(cookies);
    const scopes = entries => entries.filter(c => c.name === base.name)
      .map(c => [c.path, c.partitionKey, c.value]).sort();
    assert.deepEqual(scopes(await context.cookies()), scopes(cookies));
    await first.fetch(site.base + '/ok', t.signal);
    const bytes = await readFile(path), previous = first.session.state.browser_state;
    const read = context.cookies.bind(context);
    context.cookies = async (...args) => [...await read(...args), { ...base, value: 'conflict' }];
    await assert.rejects(first.fetch(site.base + '/ok', t.signal), { code: 'STORAGE_ERROR', stage: 'session' });
    assert.ok(previous === first.session.state.browser_state);
    await first.close();
    assert.ok(bytes.equals(await readFile(path)));
    const second = create();
    await second.fetch(site.base + '/read-session', t.signal);
    assert.ok(second.session.restoredFromDisk);
    assert.deepEqual(scopes(await second.generation.context.cookies()), scopes(cookies));
  });
}

async function unownedRequest(proxy, method, target, signal) {
  const address = new URL(proxy.url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: address.hostname, port: address.port, agent: false, method, signal,
      path: method === 'GET' ? target.href : target.host,
      headers: { 'proxy-authorization': 'Basic ' + Buffer.from(address.username + ':' + address.password).toString('base64') },
    });
    req.on('error', err => err.code === 'ECONNRESET' ? resolve('closed') : reject(err));
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.end();
  });
}

for (const [mode, backend] of [['browser', 'chromium'], ['stealth', 'camoufox']]) {
  test(mode + ' rejects a late GET before ownership without masking a cookie conflict', { timeout: 90000 }, async t => {
    await using resources = new AsyncDisposableStack();
    const { site, first, path } = await openSession(resources, mode, backend, t.signal);
    const generation = first.generation, open = generation.newPage.bind(generation);
    const prior = first.session.state, bytes = await readFile(path);
    const cookies = generation.context.cookies.bind(generation.context);
    let invoked = false, reply;
    generation.newPage = async () => {
      reply = await unownedRequest(generation.proxy, 'GET', new URL('/late', site.base), t.signal);
      return open();
    };
    generation.context.cookies = async (...args) => {
      const result = await cookies(...args);
      const original = result.find(c => c.name === 'fixture_session');
      assert.ok(original);
      invoked = true;
      return [...result, { ...original, value: 'conflict' }];
    };
    await assert.rejects(first.fetch(site.base + '/ok', t.signal), { code: 'STORAGE_ERROR', stage: 'session' });
    assert.equal(reply, 'closed');
    assert.ok(invoked);
    assert.ok(!site.hits.some(row => row.url === '/late'));
    assert.equal(first.session.state, prior);
    await first.close();
    assert.deepEqual(await readFile(path), bytes);
  });

  test(mode + ' keeps CONNECT closed until the first page is bound', { timeout: 90000 }, async t => {
    await using resources = new AsyncDisposableStack();
    const { site, first, create } = await openSession(resources, mode, backend, t.signal);
    await first.close();
    const target = resources.use(http.createServer());
    let connections = 0;
    target.on('connection', socket => { connections++; socket.destroy(); });
    await once(target.listen(0, '127.0.0.1'), 'listening');
    const url = new URL('http://127.0.0.1:' + target.address().port + '/');
    const second = create(), { proxy, gate } = second.generation;
    const bind = gate.bind.bind(gate);
    let reply;
    gate.bind = async (...args) => {
      // Start the actual binding so storage restoration no longer owns the
      // local control channel, but withhold its completion from the backend.
      [, reply] = await Promise.all([bind(...args), unownedRequest(proxy, 'CONNECT', url, t.signal)]);
    };
    const result = await second.fetch(site.base + '/read-session', t.signal);
    assert.equal(reply, 'closed');
    assert.equal(connections, 0);
    assert.ok(result.text.includes('cookie:yes/storage:saved'));
  });
}
