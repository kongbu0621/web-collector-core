import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, get, Agent } from 'node:http';
import { once } from 'node:events';
import { GuardProxy } from '../dist/backends/guard-proxy.js';
import { source } from './fixture.mjs';
import { validateConfig } from '../dist/index.js';

test('keep-alive expiry after a successful request cannot poison another operation', { timeout: 5000 }, async () => {
  const server = createServer((_req,res) => { res.setHeader('connection','keep-alive'); res.end('ok'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const proxy = new GuardProxy(validateConfig(source({ limits: { http_timeout_ms: 2000 } })));
  const agent = new Agent({ keepAlive: true, timeout: 3000 });
  try {
    proxy.server.keepAliveTimeout = 30;
    proxy.server.keepAliveTimeoutBuffer = 10;
    await proxy.start();
    const url = new URL(proxy.url);
    let expired = false;
    proxy.server.on('connection', socket => socket.on('timeout', () => { expired = true; }));
    const request = get({ agent, hostname: url.hostname, port: url.port,
      path: 'http://127.0.0.1:' + server.address().port + '/',
      headers: { 'proxy-authorization': 'Basic ' + Buffer.from(url.username + ':' + url.password).toString('base64') } });
    const [res] = await once(request, 'response');
    const closed = once(res.socket, 'close');
    assert.equal(res.statusCode, 200);
    res.resume();
    await once(res, 'end');
    await closed;
    assert.equal(expired, true);
    assert.equal(proxy.last_error, null);
  } finally {
    agent.destroy(); await proxy.close(); server.close();
  }
});
