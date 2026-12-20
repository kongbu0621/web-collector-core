import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { endpoint, permitted, outcome, finalOutcome } from '../scripts/diagnose-practice-proxy.mjs';

const site = 'https://www.scrapingcourse.com';
const dynamic = site + '/javascript-rendering';
const challenge = site + '/antibot-challenge';
const request = (url, type = 'document', method = 'GET', redirect = false) => ({
  url: () => url, resourceType: () => type, method: () => method, redirectedFrom: () => redirect
});
const allow = () => true;

test('practice diagnostic accepts only a credential-free numeric loopback endpoint', () => {
  for (const port of ['1', '65535', '8080/']) {
    const value = 'http://127.0.0.1:' + port;
    assert.equal(endpoint(value), value);
  }
  for (const value of [undefined, '', 'http://localhost:80', 'http://127.0.0.1', 'http://127.0.0.1:0',
    'https://127.0.0.1:80', 'http://[::1]:90', 'http://127.0.0.1:65536', 'http://127.0.0.1:12/path',
    'http://127.0.0.1:80?secret', 'http://127.0.0.1:80#secret', 'http://user:secret@127.0.0.1:99',
    'http://127.0.0.1:88@invalid.test', 'http://192.0.2.1:99', 'http://127.0.0.1:80\n']) {
    assert.throws(() => endpoint(value), { message: 'INVALID_PROXY' });
  }
});

test('practice diagnostic limits initial navigation and subrequests to the selected GET exercise', () => {
  for (const target of [dynamic, challenge]) {
    assert.ok(permitted(target, request(target), allow));
    assert.ok(!permitted(target, request(target), () => false));
    assert.ok(!permitted(target, request(target, 'document', 'POST'), allow));
    assert.ok(!permitted(target, request(target, 'document', 'GET', true), allow));
    assert.ok(!permitted(target, request(target + '?x=1'), allow));
    assert.ok(!permitted(target, request(site + '/ecommerce/'), allow));
  }
  assert.ok(!permitted(challenge, request(dynamic), allow));
  const json = site + '/ajax/products/json';
  const script = site + '/build/assets/app-valid_1.js';
  for (const [url, type] of [[json, 'fetch'], [json + '?page=1', 'xhr'], [script, 'script']]) {
    assert.ok(permitted(dynamic, request(url, type), allow));
    assert.ok(!permitted(challenge, request(url, type), allow));
    assert.ok(!permitted(dynamic, request(url, type), () => false));
    assert.ok(!permitted(dynamic, request(url, type, 'POST'), allow));
    for (const other of ['http://www.scrapingcourse.com', site + '.invalid', site + ':8443', 'https://user@www.scrapingcourse.com']) {
      assert.ok(!permitted(dynamic, request(url.replace(site, other), type), allow));
    }
  }
  assert.ok(!permitted(dynamic, request(json, 'script'), allow));
  assert.ok(!permitted(dynamic, request(script + '.html', 'script'), allow));
});

test('practice probe never promotes a challenge, denial, rate limit or empty response to content', () => {
  for (const [code, marker, expected] of [[401, true, 'AUTH_REQUIRED'], [429, true, 'RATE_LIMITED'],
    [403, false, 'DENIED'], [403, true, 'CHALLENGE'], [200, true, 'CHALLENGE'],
    [302, false, 'HTTP_ERROR'], [503, false, 'HTTP_ERROR']]) {
    for (const valid of [true, false]) assert.equal(outcome(code, marker, valid), expected);
  }
  assert.equal(outcome(200, false, false), 'UNVERIFIED');
  assert.equal(outcome(200, false, true), 'CONTENT');
});

test('a late 429 outlives a DOM timeout or a provisional content result', () => {
  const timeout = { name: 'TimeoutError', message: 'wait expired' };
  assert.equal(finalOutcome({http:200,rate_limited:true}, timeout), 'RATE_LIMITED');
  assert.equal(finalOutcome({http:200,rate_limited:true,result:'CONTENT'}), 'RATE_LIMITED');
  assert.equal(finalOutcome({http:429}, timeout), 'RATE_LIMITED');
  assert.equal(finalOutcome({http:200}, timeout), 'TIMEOUT');
  assert.equal(finalOutcome({http:200,result:'CONTENT'}, new Error('close failed')), 'PROBE_ERROR');
  assert.equal(finalOutcome({}, new Error('ERR_CERT_AUTHORITY_INVALID')), 'TLS_ERROR');
});

test('A25 practice probe distinguishes navigation failures from URLs and call logs', () => {
  for (const [message, expected] of [
    ['net::ERR_CONNECTION_RESET at https://fixture.invalid/ERR_CERT_DATE_INVALID', 'PROBE_ERROR'],
    ['page.goto: failed\nCall log:\n  - navigating to https://fixture.invalid/SEC_ERROR_UNKNOWN_ISSUER', 'PROBE_ERROR'],
    ['MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT at https://fixture.invalid/timeout', 'TLS_ERROR'],
    ['NS_ERROR_NET_TIMEOUT at https://fixture.invalid/ssl', 'TIMEOUT'],
  ]) {
    const error = new Error(message);
    assert.equal(finalOutcome({}, error), expected);
    assert.equal(finalOutcome({http: 429}, error), 'RATE_LIMITED');
  }
});

test('practice probe requires opt-in and redacts configuration errors before dialing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'probe-denial-'));
  try {
    for (const flags of [[], ['--use-https-proxy']]) {
      const proc = spawnSync(process.execPath, ['scripts/diagnose-practice-proxy.mjs', ...flags,
        '--browser-manifest', join(dir, 'absent'), '--report', join(dir, 'forbidden')], {
        env: { PATH: process.env.PATH, HTTPS_PROXY: 'http://user:DO_NOT_LOG@127.0.0.1:1' }, encoding: 'utf8', timeout: 15000
      });
      assert.equal(proc.status, 2);
      assert.equal(proc.stdout, '');
      assert.match(proc.stderr, /Practice network probe failed/);
      assert.doesNotMatch(proc.stderr, /DO_NOT_LOG|127\.0\.0\.1|absent|forbidden/);
      assert.deepEqual(await readdir(dir), []);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
