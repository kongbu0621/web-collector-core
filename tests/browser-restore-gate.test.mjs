import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { validateConfig } from '../dist/index.js';
import { BrowserRequestGate } from '../dist/backends/request-gate.js';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { source, fixture } from './fixture.mjs';

function send(proxy, method, path, body) {
  const { hostname, port, username, password } = new URL(proxy.url);
  const authorization = Buffer.from(username + ':' + password).toString('base64');
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method, agent: false,
      headers: { 'Proxy-Authorization': 'Basic ' + authorization } }, response => {
      let text = '';
      response.setEncoding('utf8').on('data', part => { text += part; });
      response.on('end', () => resolve({ status: response.statusCode, text }));
      response.on('error', reject);
    });
    req.on('connect', (response, socket) => { socket.destroy(); resolve({ status: response.statusCode }); });
    req.on('error', reject);
    req.end(body);
  });
}

test('Camoufox storage navigation is single use, scoped to one tab and cancellable', { timeout: 10000 }, async () => {
  await using cleanup = new AsyncDisposableStack();
  const controller = new AbortController(), failures = [];
  const gate = new BrowserRequestGate('camoufox', async () => failures.push('dispatch'), e => failures.push(e.code));
  cleanup.defer(() => gate.close());
  const proxy = new GuardProxy(validateConfig(source()), undefined, gate);
  cleanup.defer(() => proxy.close());
  await proxy.start();
  const path = gate.controlUrl + '/restore';
  const check = async (url, tab_id = 1, extras = {}) =>
    JSON.parse((await send(proxy, 'POST', path, JSON.stringify({ url, tab_id, ...extras }))).text).allow;
  const first = 'http://127.0.0.1:4444', second = 'https://127.0.0.1:4444';
  assert.equal(await check(first + '/'), false);
  await gate.attach({}, { origins: [first, second], signal: controller.signal });
  assert.equal(gate.localOnly, true);
  await assert.rejects(gate.bind({}, controller.signal), { code: 'INTERNAL_ERROR' });
  for (const url of [first, first + '/a', first + '/?', first + '/#', 'https://127.0.0.1/', 'http://127.0.0.1:4445/'])
    assert.equal(await check(url), false);
  assert.equal(await check(first + '/', -1), false);
  assert.equal(await check(first + '/', 3, { additional: true }), false);
  assert.equal((await send(proxy, 'GET', path)).status, 403);
  const duplicate = '{"url":"invalid","url":"' + first + '/","tab_id":1}';
  assert.equal(JSON.parse((await send(proxy, 'POST', path, duplicate)).text).allow, false);
  assert.deepEqual((await Promise.all([check(first + '/'), check(first + '/')])).sort(), [false, true]);
  assert.equal(await check(second + '/', 2), false);
  controller.abort();
  assert.equal(await check(second + '/'), false);
  assert.equal(gate.localOnly, true);
  assert.deepEqual(failures, []);
});

test('Camoufox restore blocks authenticated HTTP and CONNECT at the proxy', { timeout: 10000 }, async () => {
  await using cleanup = new AsyncDisposableStack();
  const site = await fixture();
  cleanup.defer(() => site.close());
  const controller = new AbortController(), failures = [];
  const gate = new BrowserRequestGate('camoufox', async () => {}, error => failures.push(error));
  cleanup.defer(() => gate.close());
  const proxy = new GuardProxy(validateConfig(source()), async () => failures.push('authorized'), gate);
  cleanup.defer(() => proxy.close());
  await proxy.start();
  await gate.attach({}, { origins: [site.base], signal: controller.signal });
  for (const end of [false, true]) {
    if (end) controller.abort();
    assert.equal((await send(proxy, 'GET', site.base + '/')).status, 403);
    assert.equal((await send(proxy, 'CONNECT', new URL(site.base).host)).status, 403);
  }
  assert.deepEqual(failures, []);
  assert.equal(site.hits.length, 0);
});
