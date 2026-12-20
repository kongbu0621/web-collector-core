import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function command(dir, path, options) {
  const p = spawnSync(process.execPath, ['--import', './tests/diagnostics/practice-proxy.mjs',
    'scripts/diagnose-practice-proxy.mjs', '--use-https-proxy',
    '--browser-manifest', join(dir, 'fixture'), '--report', path], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: dir, TEMP: dir, TMP: dir,
      HTTPS_PROXY: 'http://127.0.0.1:1', PROBE_CASE: JSON.stringify(options) },
    encoding: 'utf8', timeout: 15000
  });
  assert.ifError(p.error);
  assert.doesNotMatch(p.stderr + p.stdout, /private-fixture-detail/);
  return p;
}

function probe(options, preflight = false, home = 'CONTENT') {
  const dir = mkdtempSync(join(tmpdir(), 's58-cli-'));
  try {
    const path = join(dir, 'report.json');
    const p = command(dir, path, options);
    // The six historical challenge responses are deliberately unsuccessful.
    assert.equal(p.status, preflight ? 2 : 1, p.stderr);
    const trace = JSON.parse(p.stdout);
    assert.deepEqual(readdirSync(dir), preflight ? [] : ['report.json']);
    if (preflight) {
      assert.match(p.stderr, /Practice network probe failed/);
      assert.deepEqual(trace, { sent: [0], closed: 0, aborted: 0 });
      return;
    }
    const raw = readFileSync(path, 'utf8');
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.doesNotMatch(raw + p.stdout + p.stderr, /private-fixture-detail/);
    assert.equal(p.stderr, '');
    const report = JSON.parse(raw);
    assert.equal(report.acceptance, 'NOT_EVALUATED');
    assert.equal(report.collector_executed, false);
    assert.equal(report.diagnostic_only, true);
    assert.equal(report.samples[0].result, home);
    assert.equal(trace.closed, report.samples.length - 1);
    return { trace, report, row: report.samples[1] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const heading = '<h1>Scraping</h1>';
const exercise = '<a href="/javascript-rendering">Exercise</a>';
for (const [name, html, valid] of [
  ['relative', heading + '<a href="./javascript-rendering#part">Open</a>', true],
  ['absolute', heading + '<a href="https://www.scrapingcourse.com:443/javascript-rendering">Open</a>', true],
  ['nested heading', '<h1>Scrap<em>ing</em></h1>' + exercise, true],
  ['unrelated malformed link', heading + '<a href="http://[">unrelated</a>' + exercise, true],
  ['other site', heading + '<a href="https://else.invalid/javascript-rendering">Open</a>'],
  ['different base', '<base href="https://else.invalid/">' + heading + exercise],
  ['different directory', '<base href="/sub/">' + heading + '<a href="javascript-rendering">Open</a>'],
  ['path suffix', heading + '<a href="/javascript-rendering-more">Open</a>'],
  ['query only', heading + '<a href="/?q=javascript-rendering">Open</a>'],
  ['fragment only', heading + '<a href="#javascript-rendering">Open</a>'],
  ['query on exercise', heading + '<a href="/javascript-rendering?p=2">Open</a>'],
  ['two headings', '<h1>Scrap</h1><h1>ing</h1>' + exercise],
  ['template link', heading + '<template>' + exercise + '</template>'],
  ['script heading', '<h1><script>Scraping</script></h1>' + exercise]
]) {
  test('S5.8 homepage / ' + name, () => {
    const { report, trace } = probe({ html }, false, valid ? 'CONTENT' : 'UNVERIFIED');
    assert.equal(report.samples.length, valid ? 9 : 1);
    assert.equal(trace.sent.length, valid ? 14 : 2);
  });
}

for (const [status, flagged, expected] of [
  [200, false, 'PROBE_ERROR'], [200, true, 'CHALLENGE'], [401, true, 'AUTH_REQUIRED'],
  [403, false, 'DENIED'], [403, true, 'CHALLENGE'], [407, false, 'PROBE_ERROR'],
  [429, true, 'RATE_LIMITED'], [503, false, 'HTTP_ERROR']
]) {
  test('S5.8 homepage / unreadable ' + status + ' / ' + expected, () => {
    const { report, trace } = probe({ homeStatus: status, homeChallenge: flagged, homeReadError: true }, false, expected);
    assert.equal(report.samples.length, 1);
    assert.equal(report.samples[0].http, status);
    assert.equal(trace.sent.length, 2);
  });
}

for (const homeMime of ['text/plain', 'text/html-extra', 'application/json']) {
  test('S5.8 homepage / ' + homeMime, () => {
    assert.equal(probe({ homeMime }, false, 'UNVERIFIED').trace.sent.length, 2);
  });
}

for (const [name, options, expected] of [
  ['close', { closeError: true }, 'PROBE_ERROR'],
  ['remove', { removeError: true }, 'PROBE_ERROR'],
  ['both', { closeError: true, removeError: true }, 'PROBE_ERROR'],
  ['wait timeout', { phase: 'wait', statuses: [], removeError: true }, 'TIMEOUT'],
  ['rate limited', { phase: 'close', statuses: [429], removeError: true }, 'RATE_LIMITED'],
  ['auth required', { phase: 'close', statuses: [401], closeError: true }, 'AUTH_REQUIRED']
]) {
  test('S5.8 cleanup / ' + name, () => {
    const { report, trace, row } = probe(options);
    assert.equal(report.samples.length, 2);
    assert.equal(trace.closed, 1);
    assert.equal(row.cleanup_failed, true);
    assert.equal(row.result, expected);
  });
}

test('S5.8 cleanup / route during close', () => {
  const { trace } = probe({ routeOnClose: true });
  assert.equal(trace.aborted, 1);
  assert.equal(trace.sent.length, 14);
});

for (const fault of ['occupied', 'missing parent', 'race', 'partial', 'short', 'publish']) {
  test('S5.8 report / ' + fault, () => {
    const dir = mkdtempSync(join(tmpdir(), 's58-output-'));
    try {
      const path = join(dir, fault === 'missing parent' ? 'missing' : '', 'report.json');
      if (fault === 'occupied') writeFileSync(path, 'keep', { flag: 'wx' });
      const p = command(dir, path, { fault });
      assert.equal(p.status, 2);
      assert.match(p.stderr, /Practice network probe failed/);
      const trace = JSON.parse(p.stdout);
      assert.equal(trace.sent.length, ['occupied', 'missing parent'].includes(fault) ? 0 : 14);
      const preserved = ['occupied', 'race'].includes(fault);
      assert.deepEqual(readdirSync(dir), preserved ? ['report.json'] : []);
      if (preserved) assert.equal(readFileSync(path, 'utf8'), 'keep');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const [name, options, expected] of [
  ['array', {}, true], ['object', { body: '{"products":[1]}', mime: 'Application/Products+JSON' }, true],
  ['HTML with 200', { body: '<html>' }], ['malformed', { body: '[1,' }],
  ['invalid UTF-8', { body: 'encoding' }], ['read failure', { body: 'failed' }],
  ['unresolved body', { body: 'pending' }], ['null', { body: 'null' }], ['scalar', { body: '1' }],
  ['empty array', { body: '[]' }], ['empty object', { body: '{}' }],
  ['wrong media type', { mime: 'text/html' }], ['media type suffix', { mime: 'application/json-lines' }],
  ['different request', { unrouted: true }], ['challenge marker', { apiChallenge: true }]
]) {
  test('S5.8 dynamic evidence / ' + name, () => {
    const { report } = probe(options);
    assert.equal(report.samples.length, 9);
    for (const row of report.samples.slice(1, 3)) {
      assert.equal(row.records, 1);
      assert.equal(row.json_received, !!expected);
      assert.equal(row.result, expected ? 'CONTENT' : options.apiChallenge ? 'CHALLENGE' : 'UNVERIFIED');
    }
    for (const row of report.samples.slice(3)) assert.equal(row.result, 'CHALLENGE');
  });
}

for (const [status, result] of [[401, 'AUTH_REQUIRED'], [403, 'DENIED'], [407, 'PROBE_ERROR'], [429, 'RATE_LIMITED']]) {
  for (const phase of ['load', 'wait', 'close', 'close error', 'navigation']) {
    test('S5.8 stop / ' + status + ' / ' + phase, () => {
      const closeError = phase === 'close error';
      const { row, report, trace } = probe(phase === 'navigation' ? { navigation: status } :
        { phase: closeError ? 'close' : phase, statuses: [status], closeError });
      assert.equal(report.samples.length, 2);
      assert.equal(row.result, result);
      assert.equal(row.stop_http, status);
      assert.equal(row.http, phase === 'navigation' ? undefined : 200);
      assert.equal(trace.aborted, phase === 'load' ? 1 : 0);
      assert.equal(trace.sent.length, phase === 'navigation' ? 3 : 5);
    });
  }
}

for (const statuses of [[401, 429], [429, 403], [403, 401]]) {
  test('S5.8 competing responses / ' + statuses.join(', '), () => {
    const { row, report } = probe({ phase: 'close', statuses });
    assert.equal(report.samples.length, 2);
    assert.equal(row.stop_http, statuses.includes(429) ? 429 : 403);
    assert.equal(row.result, statuses.includes(429) ? 'RATE_LIMITED' : 'DENIED');
  });
}

for (const options of [{ robotsChallenge: true }, { robotsMime: 'text/plain-extra' }, { delay: 11 }]) {
  test('S5.8 preflight / ' + JSON.stringify(options), () => probe(options, true));
}

for (const options of [{}, { stall: 12000 }, { delay: 3, stall: 20000 }, { delay: 10 }, { jump: -60000 }]) {
  test('S5.8 pacing / ' + JSON.stringify(options), () => {
    const { report, trace } = probe(options);
    const expected = Math.max(1500, (options.delay ?? 0) * 1000);
    assert.equal(report.min_interval_ms, expected);
    assert.equal(trace.sent.length, 14);
    for (const [i, time] of trace.sent.slice(1).entries()) assert.ok(time - trace.sent[i] >= expected);
    for (const row of report.samples.slice(1)) assert.ok(row.elapsed_ms >= 0);
  });
}
