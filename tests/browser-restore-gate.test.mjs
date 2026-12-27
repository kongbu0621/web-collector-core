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

// Split an internal message at a deterministic point so a transition between
// receiving the headers and finishing the body does not depend on timers.
function controls(t) {
  const decisions = [], failures = [];
  const gate = new BrowserRequestGate('camoufox', async request => { decisions.push(request); },
    error => failures.push([error.code, error.stage]));
  t.after(() => gate.close());
  async function post(name, body, between) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    let response;
    await gate.handle({
      method: 'POST', url: gate.controlUrl + '/' + name,
      async *[Symbol.asyncIterator]() {
        yield bytes.subarray(0, 1);
        await between?.();
        yield bytes.subarray(1);
      },
    }, { setHeader() {}, end(text) { response = JSON.parse(text); } });
    return response.allow;
  }
  async function bind(tab_id, beforeAck) {
    await post('ready', {});
    let id;
    await gate.bind({ async evaluate(_fn, url) {
      id = url.split('/').at(-1);
      const ack = { binding_id: id, tab_id };
      await beforeAck?.(ack);
      assert.equal(await post('bound', ack), true);
    } }, t.signal);
    return id;
  }
  const decision = binding_id => ({ binding_id, url: 'https://fixture.invalid/', type: 'main_frame',
    method: 'GET', redirect_count: 0, body_bytes: 0 });
  return { gate, post, bind, decision, decisions, failures };
}

test('Camoufox restore cannot claim a message that started before initialization', async t => {
  const { gate, post, failures } = controls(t);
  const origin = 'https://fixture.invalid', controller = new AbortController();
  const value = { url: origin + '/', tab_id: 7 };
  const attach = () => gate.attach({}, { origins: [origin], signal: controller.signal });
  assert.equal(await post('restore', value, attach), false);
  assert.equal(await post('restore', { ...value, tab_id: 8 }), true);
  assert.equal(await post('restore', { ...value, tab_id: 8 }), false);
  assert.deepEqual(failures, []);
});

test('Camoufox restore rejects ambiguous tab numbers without consuming an origin', async t => {
  const { gate, post, failures } = controls(t);
  const origins = ['https://first.invalid', 'https://second.invalid'];
  const controller = new AbortController();
  await gate.attach({}, { origins, signal: controller.signal });
  const value = { url: origins[0] + '/', tab_id: 1 };
  const raw = JSON.stringify(value);
  for (const token of ['1.00000000000000001', '1e-999', '1e999', '-1', '2147483648'])
    assert.equal(await post('restore', raw.replace('":1}', '":' + token + '}')), false);
  assert.equal(await post('restore', '\uFEFF' + raw), false);
  assert.equal(await post('restore', value), true);
  assert.equal(await post('restore', { ...value, url: origins[1] + '/' }, () => controller.abort()), false);
  assert.equal(gate.localOnly, true);
  assert.deepEqual(failures, []);
});

test('Camoufox malformed acknowledgements cannot select the owning tab', async t => {
  const { post, bind, failures } = controls(t);
  const id = await bind(7, async ack => {
    const raw = JSON.stringify(ack);
    for (const body of [raw.replace('{', '{"tab_id":3,'), raw.replace('{', '{"binding\\u005fid":"other",'),
      raw.replace('":7}', '":7.0000000000000001}'), '\uFEFF' + raw]) {
      assert.equal(await post('bound', body), false);
    }
  });
  assert.equal(await post('bound', { binding_id: id, tab_id: 8 }), false);
  assert.deepEqual(failures, []);
});

test('Camoufox decisions require unambiguous UTF-8 and lossless numeric fields', async t => {
  const { post, bind, decision, decisions, failures } = controls(t);
  const valid = decision(await bind(1)), raw = JSON.stringify(valid);
  const broken = Buffer.from(raw);
  broken[broken.indexOf('fixture')] = 0xff;
  const invalid = [broken, '\uFEFF' + raw, raw.replace('{', '{"method":"HEAD",'),
    raw.replace('{', '{"\\u0075rl":"other",'), raw.replace('count":0', 'count":1e-999'),
    raw.replace('bytes":0', 'bytes":1.00000000000000001')];
  for (const body of invalid) assert.equal(await post('check', body), false);
  assert.deepEqual(decisions, []);
  assert.deepEqual(failures, invalid.map(() => ['POLICY_DENIED', 'browser_guard']));
  assert.equal(await post('check', valid), true);
  assert.equal(decisions.length, 1);
});

test('Camoufox decisions arriving before acknowledgement cannot inherit it during a read', async t => {
  const { post, bind, decision, decisions, failures } = controls(t);
  const id = await bind(2, async ack => {
    const confirm = async () => assert.equal(await post('bound', ack), true);
    assert.equal(await post('check', decision(ack.binding_id), confirm), false);
  });
  assert.deepEqual(decisions, []);
  assert.deepEqual(failures, []);
  assert.equal(await post('check', decision(id)), true);
  assert.equal(decisions.length, 1);
});

test('Camoufox stale decision fields cannot fail a later page', async t => {
  const { gate, post, bind, decision, decisions, failures } = controls(t);
  const prior = await bind(1);
  await gate.unbind();
  const active = await bind(2);
  const invalid = { ...decision(prior), redirect_count: -1 };
  assert.equal(await post('check', invalid), false);
  const lossy = JSON.stringify(invalid).replace('count":-1', 'count":1e-999');
  assert.equal(await post('check', lossy), false);
  assert.deepEqual(failures, []);
  assert.equal(await post('check', { ...invalid, binding_id: active }), false);
  assert.equal(await post('check', lossy.replace(prior, active)), false);
  assert.deepEqual(failures, [['POLICY_DENIED', 'browser_guard'], ['POLICY_DENIED', 'browser_guard']]);
  assert.deepEqual(decisions, []);
  assert.equal(await post('check', decision(active)), true);
  assert.equal(decisions.length, 1);
});
