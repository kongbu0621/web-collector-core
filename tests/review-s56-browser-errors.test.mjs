import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {request} from 'playwright';
import {CollectorError, validateConfig} from '../dist/index.js';
import {BrowserBackend} from '../dist/backends/browser.js';
import {browserError} from '../dist/backends/browser-errors.js';
import {source} from './fixture.mjs';

const host = '127.0.0.1';
const noop = async () => {};

// Use Playwright's own exception formatting without requiring browser binaries.
for (const [path, expected] of [
  ['/certificate', 'NETWORK_ERROR'], ['/ssl', 'NETWORK_ERROR'], ['/timeout', 'NETWORK_ERROR'],
  ['/stall/certificate', 'TIMEOUT'],
]) {
  test('A25 Playwright call log / ' + path, async t => {
    const server = createServer((req, res) => {
      if (!req.url.startsWith('/stall')) req.socket.destroy();
    });
    server.listen(0, host);
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const client = await request.newContext();
    t.after(() => client.dispose());
    const url = 'http://' + host + ':' + server.address().port + path;
    await assert.rejects(client.get(url, {timeout: 1500}), error => {
      assert.ok(error.message.includes(url));
      assert.equal(error.name, expected === 'TIMEOUT' ? 'TimeoutError' : 'Error');
      const caught = browserError(error, true);
      assert.equal(caught.code, expected);
      assert.ok(!caught.message.includes(url));
      return true;
    });
  });
}

for (const [cause, expected] of [
  ['net::ERR_CERT_AUTHORITY_INVALID', 'TLS_ERROR'],
  ['net::ERR_SSL_PROTOCOL_ERROR', 'TLS_ERROR'],
  ['SEC_ERROR_UNKNOWN_ISSUER', 'TLS_ERROR'],
  ['SEC_ERROR_REVOKED_CERTIFICATE', 'TLS_ERROR'],
  ['MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT', 'TLS_ERROR'],
  ['SSL_ERROR_BAD_CERT_DOMAIN', 'TLS_ERROR'],
  ['TLS handshake failed', 'TLS_ERROR'],
  ['net::ERR_CONNECTION_TIMED_OUT', 'TIMEOUT'],
  ['NS_ERROR_NET_TIMEOUT', 'TIMEOUT'],
  ['net::ERR_CONNECTION_RESET', 'NETWORK_ERROR'],
  ['NS_ERROR_NET_RESET', 'NETWORK_ERROR'],
]) {
  test('A25 navigation cause / ' + cause, () => {
    const message = 'page.goto: ' + cause;
    const variants = [message, message + ' at https://site.invalid/ssl?next=timeout',
      message + ' at HTTP://certificate.invalid/ERR_CERT_DATE_INVALID',
      message + '\nCall log:\n  - waiting for locator("#certificate")',
      message + '\r\nCall log:\r\n  - timeout while navigating'];
    for (const variant of variants) {
      const actual = browserError(new Error(variant), true);
      assert.equal(actual.code, expected, variant);
      assert.equal(actual.stage, 'browser');
      assert.doesNotMatch(actual.message, /invalid\/|locator|page.goto|Call log/);
    }
  });
}

test('A25 navigation keeps connection loss, a typed timeout and classified failures', () => {
  const failure = new Error('Connection closed at https://site.invalid/ssl');
  assert.equal(browserError(failure, false).code, 'BROWSER_CRASH');
  const timeout = Object.assign(new Error('waiting for certificate selector'), {name: 'TimeoutError'});
  assert.equal(browserError(timeout, true).code, 'TIMEOUT');
  const classified = new CollectorError('STORAGE_ERROR', 'storage', 'certificate timeout');
  assert.equal(browserError(classified, false), classified);
});

// Exercise the response listener and navigation failure together. A URL that
// resembles an error must not hide the main response or change retry policy.
for (const [status, code] of [[403, 'POLICY_DENIED'], [503, 'HTTP_ERROR']]) {
  for (const segment of ['certificate', 'timeout']) {
    test('A25 main response ' + status + ' / ' + segment, async t => {
      const url = 'https://' + host + '/' + segment;
      const config = validateConfig(source({mode: 'browser', respect_robots_txt: false}));
      const backend = new BrowserBackend(config, {backend: 'chromium', version: 'fixture'},
        {ensureRobots: noop, pace: noop}, '');
      t.after(() => backend.close());
      const frame = {}, page = Object.assign(new EventEmitter(), {
        mainFrame: () => frame, url: () => url, isClosed: () => false, close: noop,
        async goto() {
          page.emit('response', {status: () => status, frame: () => frame, url: () => url,
            request: () => ({isNavigationRequest: () => true}),
            headers: () => ({'content-type': 'text/html'})});
          throw new Error('page.goto: net::ERR_CONNECTION_RESET at ' + url);
        },
      });
      const generation = backend.generation;
      Object.assign(generation, {
        start: noop, ready: true, browser: Object.assign(new EventEmitter(), {isConnected: () => true}),
        context: Object.assign(new EventEmitter(), {newPage: async () => page, isClosed: () => false, unrouteAll: noop}),
      });
      Object.assign(generation.gate, {bind: noop, unbind: noop, idle: noop});
      await assert.rejects(backend.fetch(url, t.signal), {code, stage: 'http', retryable: status === 503});
      assert.equal(backend.last_page.status, status);
      assert.deepEqual(page.eventNames(), []);
    });
  }
}
