// The release check trusts a pinned reviewer, never a key or verdict supplied
// by workflow inputs. Only fixed public fields may enter the acceptance archive.
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { maximumIntervalMs, minimumIntervalMs, minimumPreflightMs, modes, negativeDigest,
  plan, practiceWindowMs, preflight, runTimeoutMs, targets } from '../../scripts/practice-plan.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { sha } from './evidence.mjs';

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
function validate(card, expected) {
  const { report, platform, started, checked, interval, samples } = card;
  const { head, tree, build, tests, dependencies, integrity, checkedAt } = expected;
  for (const pin of [head, tree]) assert.match(pin, /^[a-f0-9]{40}$/);
  for (const pin of [build, tests, dependencies, report]) assert.match(pin, hash);
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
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
    assert.ok(Number.isSafeInteger(duration_ms) && duration_ms >= 0 &&
      duration_ms <= runTimeoutMs && duration_ms <= to - from + 1);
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

function authority() {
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
  validate(card, expected);
  return card;
}

export function practiceCheck(checks, token) {
  if (token === '') return { id, status: 'BLOCKED' };
  try {
    const evidence = name => {
      const row = checks.find(c => c.id === name);
      assert.equal(row.status, 'PASS');
      return row.evidence;
    };
    const { head, tree, checkedAt, sha256 } = evidence('baseline');
    const { build, testsSha256 } = evidence('core');
    const { integrity } = evidence('consumer');
    const card = verifyReceipt(token, { head, tree, checkedAt, build, tests: testsSha256,
      dependencies: sha256['package-lock.json'], integrity });
    return { id, status: 'PASS', receipt: token, reportSha256: card.report };
  } catch {
    // Invalid input can contain arbitrary text. Never log or archive it.
    return { id, status: 'FAIL', receipt: 'invalid' };
  }
}

export function receiptFrom(result) {
  return result.releaseChecks.find(row => row.id === id)?.receipt ?? '';
}
