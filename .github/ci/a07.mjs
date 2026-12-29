// The release check trusts a pinned reviewer, never a key or verdict supplied
// by workflow inputs. Only fixed public fields may enter the acceptance archive.
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { maximumIntervalMs, minimumIntervalMs, minimumPreflightMs, modes, negativeDigest,
  plan, practiceWindowMs, preflight, targets, validRunDuration } from '../../scripts/practice-plan.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { sha } from './evidence.mjs';
import { reviewedCoreSha256 } from './trace.mjs';

const schema = 'web-collector-core/a07/v1';
const id = 'A07 authorized source and applicable sample';
const hash = /^[a-f0-9]{64}$/;
const timestamp = text => {
  assert.equal(new Date(text).toISOString(), text);
  return Date.parse(text);
};

export function publicReceipt(result, report) {
  const { inputs, samples, permission } = result;
  assert.equal(result.acceptance, 'PASS');
  assert.equal(result.a07, 'PASS');
  assert.equal(permission.entries.length, preflight.length);
  const { key, status, sha256 } = permission.entries.at(-1);
  assert.equal(key, 'negative');
  const { head, tree, build, tests, dependencies, http, browser, platform } = inputs;
  return { schema, report, head, tree, build, tests, dependencies, integrity: inputs.package.integrity,
    platform, http, browser, started: permission.started, checked: permission.checked, interval: permission.interval,
    negative: { status, sha256 }, samples: samples.map(row => {
      assert.equal(row.valid_content, true);
      assert.equal(row.partial, false);
      assert.equal(row.code, null);
      const { kind, mode, repeat, backend, version, started_at, finished_at, duration_ms,
        http, records, contentSha256, eventsSha256 } = row;
      return { kind, mode, repeat, backend, version, started_at, finished_at, duration_ms,
        http, records, contentSha256, eventsSha256 };
    }) };
}

// The clock used for freshness is recorded by the acceptance job, so offline
// replay months later checks the original decision at the original instant.
export function validateReceipt(card, expected) {
  const { report, platform, started, checked, interval, samples } = card;
  const { head, tree, build, tests, dependencies, integrity, checkedAt } = expected;
  for (const pin of [head, tree]) assert.match(pin, /^[a-f0-9]{40}$/);
  for (const pin of [build, tests, dependencies, report]) assert.match(pin, hash);
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  assert.equal('sha512-' + Buffer.from(integrity.slice(7), 'base64').toString('base64'), integrity);
  assert.ok(['linux-arm64', 'linux-x64', 'win32-x64'].includes(platform));
  const http = readFileSync('browsers.lock.json');
  const browser = platform === 'linux-x64' ? http : readFileSync('browser-locks/' + platform + '.json');
  const { builds } = decodeJson(browser, 'platform lock');
  const versions = { http: null, browser: builds['chromium-headless'].version, stealth: builds.camoufox.version };
  const start = timestamp(started), assessed = timestamp(checkedAt);
  let previous = timestamp(checked);
  assert.ok(Number.isSafeInteger(interval) && interval >= minimumIntervalMs && interval <= maximumIntervalMs);
  assert.ok(previous - start >= minimumPreflightMs(interval) && assessed - start <= 86400000);
  assert.ok(Array.isArray(samples) && samples.length === plan.length);
  const seen = new Set();
  const rows = plan.map(({ kind, mode, repeat }, i) => {
    const { started_at, finished_at, duration_ms, eventsSha256 } = samples[i];
    const from = timestamp(started_at), to = timestamp(finished_at);
    assert.ok(from - previous >= interval && from - start < practiceWindowMs &&
      to >= from && to <= assessed && to - start <= practiceWindowMs);
    assert.ok(validRunDuration(duration_ms, to - from, interval));
    assert.match(eventsSha256, hash);
    assert.ok(!seen.has(eventsSha256));
    seen.add(eventsSha256);
    previous = to;
    return { kind, mode, repeat, backend: modes[mode], version: versions[mode], started_at, finished_at,
      duration_ms, http: 200, records: targets[kind].count, contentSha256: targets[kind].digest, eventsSha256 };
  });
  assert.deepEqual(card, { schema, report, head, tree, build, tests, dependencies, integrity, platform,
    http: sha(http), browser: sha(browser), started, checked, interval,
    negative: { status: 400, sha256: negativeDigest }, samples: rows });
}

export function authority() {
  const key = createPublicKey(readFileSync(new URL('./a07-public.pem', import.meta.url)));
  assert.equal(key.asymmetricKeyType, 'ed25519');
  return key;
}

export function verifyReceipt(token, expected, key = authority()) {
  assert.ok(typeof token === 'string' && token.length <= 8192);
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/);
  const [body, signature] = token.split('.').map(x => Buffer.from(x, 'base64url'));
  assert.equal(body.toString('base64url') + '.' + signature.toString('base64url'), token);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.ok(verify(null, body, key, signature));
  const card = decodeJson(body, 'A07', false);
  assert.ok(body.equals(Buffer.from(JSON.stringify(card))));
  validateReceipt(card, expected);
  return card;
}

export function practiceCheck(checks, token) {
  // The private trials do not replace the browser regressions or the final
  // checkout check. Keep a verified receipt for replay even on a failed job.
  const status = name => checks.find(c => c.id === name)?.status;
  const required = ['baseline', 'core', 'consumer', 'browsers', 'inputs'].map(status);
  const outcome = required.includes('FAIL') ? 'FAIL'
    : token !== '' && required.every(s => s === 'PASS') ? 'PASS' : 'BLOCKED';
  if (token === '') return { id, status: outcome };
  try {
    const evidence = name => {
      const row = checks.find(c => c.id === name);
      assert.equal(row.status, 'PASS');
      return row.evidence;
    };
    // baseline.mjs emits the complete JSON object plus a newline. Bind the
    // assessment clock to that producer even when another job failed.
    const { reportSha256, ...baseline } = evidence('baseline');
    assert.equal(sha(JSON.stringify(baseline, null, 2) + '\n'), reportSha256);
    const { head, tree, checkedAt, sha256 } = baseline;
    const { build, testsSha256, trace } = evidence('core');
    assert.equal(trace?.coreSha256, reviewedCoreSha256);
    const consumer = evidence('consumer');
    const { integrity } = consumer;
    assert.equal(baseline.testsSha256, testsSha256);
    assert.equal(consumer.candidate.lock, sha256['package-lock.json']);
    const card = verifyReceipt(token, { head, tree, checkedAt, build, tests: testsSha256,
      dependencies: sha256['package-lock.json'], integrity });
    assert.equal(baseline.sha256['browsers.lock.json'], card.http);
    if (status('browsers') === 'PASS') {
      const browsers = evidence('browsers');
      assert.equal(browsers.lock, card.http);
      assert.equal(browsers.build, build);
      assert.equal(browsers.testsSha256, testsSha256);
      assert.match(consumer.sha256, hash);
      assert.equal(browsers.consumer.sha256, consumer.sha256);
    }
    return { id, status: outcome, receipt: token, reportSha256: card.report };
  } catch {
    // Invalid input can contain arbitrary text. Never log or archive it.
    return { id, status: 'FAIL', receipt: 'invalid' };
  }
}

export function receiptFrom(result) {
  return result.releaseChecks.find(row => row.id === id)?.receipt ?? '';
}
