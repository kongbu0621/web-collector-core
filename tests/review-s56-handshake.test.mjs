import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer as http} from 'node:http';
import {createServer as https} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {collect, readRun, validateConfig} from '../dist/index.js';
import {ImpitBackend} from '../dist/backends/impit.js';
import {source} from './fixture.mjs';

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return '127.0.0.1:' + server.address().port;
}

const limits = {min_interval_ms: 0, max_attempts_per_request: 2, retry_transient_errors: true,
  retry_base_ms: 1, http_timeout_ms: 10000, run_timeout_ms: 60000};
async function run(t, url, config) {
  const data_dir = await mkdtemp(join(tmpdir(), 's56-handshake-'));
  t.after(() => rm(data_dir, {recursive: true, force: true}));
  const request = {schema_version: '4', source_id: 'fixture', seed_urls: [url]};
  const events = await Array.fromAsync(collect(request, {data_dir, source: config}));
  const end = events.at(-1).data;
  assert.deepEqual(await readRun(events[0].run_id, {data_dir}), end);
  return {events, end};
}

// Refusing ALPN stops the handshake before certificate verification. A plain
// HTTP listener on an HTTPS URL instead returns an invalid first TLS record.
for (const peer of ['ALPN refusal', 'plain HTTP']) for (const browser of ['chrome', 'firefox']) {
  for (const mode of ['GET', 'HEAD', 'POST', 'auto', 'robots', 'redirect']) {
    test('A04/A25 HTTPS handshake / ' + peer + ' / ' + browser + ' / ' + mode, async t => {
      let connections = 0, requests = 0, negotiations = 0, redirects = 0;
      const serve = (_, res) => { requests++; res.end('{}'); };
      const file = name => readFile(new URL('./tls/fixture-' + name + '.pem', import.meta.url));
      const server = peer === 'plain HTTP' ? http(serve) : https({
        key: await file('key'), cert: await file('cert'),
        ALPNCallback() { negotiations++; return undefined; },
      }, serve);
      server.on('connection', () => { connections++; });
      const endpoint = 'https://' + await listen(t, server) + '/catalog';
      const entry = mode !== 'redirect' ? endpoint : 'http://' + await listen(t, http((_, res) => {
        redirects++;
        res.writeHead(302, {location: endpoint}).end();
      })) + '/entry';
      const http_request = mode === 'POST' ?
        {method: 'POST', read_only: true, idempotent: true, endpoint, json: {q: 'fixture'}} :
        {method: mode === 'HEAD' ? 'HEAD' : 'GET'};
      const config = source({schema_version: '4', respect_robots_txt: mode === 'robots', http: {browser}, limits,
        ...(mode === 'auto' ? {mode} : {http_request,
          extraction: {adapter: 'json', fields: {status: ['status']}, required_fields: ['status']}})});
      const {events, end} = await run(t, entry, config);
      assert.equal(connections, 1);
      assert.equal(negotiations, peer === 'plain HTTP' ? 0 : 1);
      assert.equal(requests, 0);
      assert.equal(redirects, Number(mode === 'redirect'));
      assert.deepEqual(events.map(e => e.type), ['run_started', 'attempt_started', 'attempt_result', 'page_result', 'run_finished']);
      const attempt = events[2].data;
      assert.equal(attempt.backend, 'impit');
      assert.equal(attempt.error.code, 'TLS_ERROR');
      assert.equal(attempt.error.retryable, false);
      assert.equal(attempt.not_before, null);
      assert.deepEqual(events[3].data.error, attempt.error);
      assert.doesNotMatch(JSON.stringify(events), /InvalidMessage|AlertReceived|NoApplicationProtocol/);
      assert.deepEqual(end.errors, {TLS_ERROR: 1});
      assert.equal(end.status, 'failed');
      assert.equal(end.counts.attempts, 1);
      assert.equal(end.counts.network_requests, 1 + redirects);
      assert.equal(end.counts.records, 0);
    });
  }
}

// A retryable interruption must still reach the second, successful attempt.
for (const code of ['NETWORK_ERROR', 'TIMEOUT']) {
  test('A04/A25 transient ' + code + ' still retries', async t => {
    let hits = 0;
    const host = await listen(t, http((req, res) => {
      if (++hits === 1) {
        if (code === 'NETWORK_ERROR') req.socket.destroy();
        return;
      }
      res.writeHead(200, {'content-type': 'text/html'}).end('<h1>ok</h1>');
    }));
    const {events, end} = await run(t, 'http://' + host + '/catalog',
      source({respect_robots_txt: false, limits: {...limits, http_timeout_ms: 1500}}));
    const attempts = events.filter(e => e.type === 'attempt_result').map(e => e.data);
    assert.equal(hits, 2);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].error.code, code);
    assert.equal(attempts[0].error.retryable, true);
    assert.ok(attempts[0].not_before);
    assert.equal(attempts[1].error, null);
    assert.equal(end.status, 'success');
    assert.equal(end.counts.records, 1);
  });
}

const native = 'Custom { kind: InvalidData, error: InvalidMessage(InvalidContentType), }';
for (const [kind, message, expected] of [
  ['plain connection', native, 'NETWORK_ERROR'],
  ['after headers', native, 'NETWORK_ERROR'],
  ['read error', native, 'NETWORK_ERROR'],
  ['different reason', 'Custom { kind: InvalidData, error: Other(1), }', 'NETWORK_ERROR'],
  ['no diagnostic', '', 'NETWORK_ERROR'],
  ['name getter', native, 'NETWORK_ERROR'],
  ['timeout', 'timed out ' + native, 'TIMEOUT'],
  ['certificate', 'InvalidCertificate(Expired)', 'TLS_ERROR'],
]) {
  test('A04/A25 transport diagnostic / ' + kind, async t => {
    const backend = new ImpitBackend(validateConfig(source({respect_robots_txt: false, limits})));
    t.after(() => backend.close());
    const error = new Error(message);
    error.name = kind === 'read error' ? 'ReadError' : 'ConnectError';
    if (kind === 'name getter') Object.defineProperty(error, 'name', {get() { throw new Error('private'); }});
    backend.client = {async fetch() {
      if (kind !== 'after headers') throw error;
      return new Response(new ReadableStream({start(controller) { controller.error(error); }}));
    }};
    const protocol = kind === 'plain connection' ? 'http' : 'https';
    await assert.rejects(backend.fetch(protocol + '://127.0.0.1/catalog', t.signal), e => {
      assert.equal(e.code, expected);
      assert.equal(e.retryable, expected !== 'TLS_ERROR');
      assert.doesNotMatch(e.message, /private|InvalidMessage|InvalidCertificate/);
      return true;
    });
  });
}
