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

function probe(options, preflight = false, home = 'CONTENT', exit = preflight ? 2 : 1) {
  const dir = mkdtempSync(join(tmpdir(), 's58-cli-'));
  try {
    const path = join(dir, 'report.json');
    const p = command(dir, path, options);
    assert.equal(p.status, exit, p.stderr);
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
    const noContext = ['pending', 'reject'].includes(options.launch?.wait) || options.inventory?.stage === 'home';
    assert.equal(trace.closed, report.samples.length - 1 - Number(noContext));
    return { trace, report, row: report.samples[1] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const heading = '<h1>Scraping</h1>';
const exercise = '<a href="/javascript-rendering">Exercise</a>';

for (const [index, name] of ['robots', 'home', 'document', 'fetch', 'script'].entries()) {
  for (const cost of [1, 1500, 1750]) {
    test('S5.8 dispatch / ' + name + ' / ' + cost, () => {
      const { trace, report } = probe({ dispatch: { index, cost }, validHeadings: true }, false, 'CONTENT', 0);
      assert.equal(trace.sent.length, 14);
      assert.equal(trace.sent[index], index * 1500 + cost);
      assert.equal(trace.sent[index + 1] - trace.sent[index], report.min_interval_ms);
    });
  }
  if (index) test('S5.8 dispatch / wake / ' + name, () => {
    const { trace } = probe({ afterWake: index, validHeadings: true }, false, 'CONTENT', 0);
    assert.equal(trace.paused, true);
    assert.equal(trace.sent.length, 14);
    for (const [i, time] of trace.sent.slice(1).entries()) assert.ok(time - trace.sent[i] >= 1500);
  });
}

test('S5.8 dispatch / body time counts toward the next interval', () => {
  const { trace } = probe({ homeTiming: { body: 1200 } });
  assert.deepEqual(trace.sent.slice(0, 3), [0, 1500, 3000]);
});

for (const [delay, interval] of [
  [1.4999, 1500], [1.5, 1500], [1.5001, 1501], [2.00025, 2001],
  [3.25, 3250], [9.9999, 10000], [10, 10000], [10.0001, null]
]) {
  test('S5.8 dispatch / delay / ' + delay, () => {
    const result = probe({ delay, dispatch: { index: 3, cost: 125 }, validHeadings: true },
      interval === null, 'CONTENT', interval === null ? 2 : 0);
    if (!result) return;
    const { report, trace } = result;
    assert.equal(report.min_interval_ms, interval);
    assert.equal(trace.sent.length, 14);
    for (const [i, time] of trace.sent.slice(1).entries()) assert.ok(time - trace.sent[i] >= interval);
  });
}

test('S5.8 interval / every millisecond and its decimal neighbors', async () => {
  const { crawlInterval } = await import('../scripts/diagnose-practice-proxy.mjs');
  for (let ms = 1500; ms <= 10000; ms++) {
    const seconds = n => Math.floor(n / 1000) + '.' + String(n % 1000).padStart(3, '0');
    for (const [value, expected] of [
      [seconds(ms - 1) + '999999999999999', ms],
      [seconds(ms), ms],
      [seconds(ms) + '000000000000001', ms + 1]
    ]) {
      assert.equal(crawlInterval('User-agent: *\nCrawl-delay: ' + value), expected, value);
    }
  }
});

const wildcard = 'User-agent: *\n';
const specific = 'User-agent: web-collector-core\n';
const other = 'User-agent: web-collector-core-extra\n';
for (const [name, policy, interval] of [
  ['exact milliseconds', wildcard + 'Crawl-delay: 2.007', 2007],
  ['above minimum', wildcard + 'Crawl-delay: 1.500000000000000001', 1501],
  ['above second', wildcard + 'Crawl-delay: 2.0000000000000001', 2001],
  ['below cap', wildcard + 'Crawl-delay: 9.999999999999999999', 10000],
  ['at cap', wildcard + 'Crawl-delay: 00010.000000000000000000', 10000],
  ['above cap', wildcard + 'Crawl-delay: 10.000000000000000001', null],
  ['leading point', wildcard + 'Crawl-delay: .500', 1500],
  ['trailing point', wildcard + 'Crawl-delay: 2.', 2000],
  ['duplicate decreasing', wildcard + 'Crawl-delay: 9\nCrawl-delay: 1', 9000],
  ['duplicate increasing', wildcard + 'Crawl-delay: 1\nCrawl-delay: 9', 9000],
  ['duplicate over cap', wildcard + 'Crawl-delay: 12\nCrawl-delay: 2', null],
  ['repeated groups', specific + 'Crawl-delay: 4.0001\n' + specific + 'Crawl-delay: 3', 4001],
  ['consecutive agents', specific + '# comment\n\n' + other + 'Crawl-delay: 8', 8000],
  ['case version CR', ' USER-AGENT : WEB-COLLECTOR-CORE/1.2\r CrAwL-Delay : 2.007 # 14', 2007],
  ['CRLF', wildcard + 'Crawl-delay: 7\r\nCrawl-delay: 3', 7000],
  ['comment only', wildcard + '# Crawl-delay: 11', 1500],
  ['unmatched group', other + 'Crawl-delay: 11\n' + wildcard + 'Crawl-delay: 3', 3000],
  ['no group', 'Crawl-delay: 11\n' + wildcard + 'Allow: /', 1500],
  ['explicit overrides wildcard', wildcard + 'Crawl-delay: 11\n' + specific + 'Crawl-delay: 3', 3000],
  ['explicit without delay', specific + 'Allow: /\n' + wildcard + 'Crawl-delay: 11', 1500],
  ['explicit zero', specific + 'Crawl-delay: 0\n' + wildcard + 'Crawl-delay: 7', 1500],
  ['shared group', wildcard + specific + 'Crawl-delay: 4\n' + wildcard + 'Crawl-delay: 11', 4000],
  ['unrelated invalid', other + 'Crawl-delay: bad\n' + wildcard + 'Crawl-delay: 5', 5000],
  ['unknown directive', wildcard + 'Other: yes\n' + other + 'Crawl-delay: 12', 1500],
  ['invalid overwritten', specific + 'Crawl-delay: bad\nCrawl-delay: 2', null],
  ['empty', wildcard + 'Crawl-delay: # missing', null],
  ['negative', wildcard + 'Crawl-delay: -2', null],
  ['exponent', wildcard + 'Crawl-delay: 1e1', null],
  ['hex', wildcard + 'Crawl-delay: 0x9', null],
  ['extra colon', wildcard + 'Crawl-delay: 1:30', null],
  ['disallowed path', wildcard + 'Crawl-delay: 2.007\nDisallow: /javascript-rendering', null],
  ['disallowed home', specific + 'Crawl-delay: 2\nDisallow: /', null]
]) {
  test('S5.8 interval / ' + name, () => {
    const result = probe({ policy, validHeadings: true }, interval === null, 'CONTENT', interval === null ? 2 : 0);
    if (!result) return;
    const { trace, report } = result;
    assert.equal(report.min_interval_ms, interval);
    assert.equal(report.samples.length, 9);
    assert.equal(trace.sent.length, 14);
    for (const [i, time] of trace.sent.slice(1).entries()) assert.equal(time - trace.sent[i], interval);
  });
}

for (const [offset, rule, unicode, ok] of [
  [-1, 'Allow: /', false, true],
  [0, 'Allow: /', true, true],
  [0, 'Disallow: /', false, false],
  [1, 'Allow: /', false, false],
  [1, 'Disallow: /javascript-rendering', true, false],
  [64, 'Disallow: /', false, false],
  [64, 'Crawl-delay: 11', true, false]
]) {
  test('S5.8 dispatch / policy / ' + offset + ' / ' + rule, () => {
    const largePolicy = { length: 2_097_152 + offset, rule, unicode };
    probe({ largePolicy, validHeadings: true }, !ok, 'CONTENT', ok ? 0 : 2);
  });
}

// Each fixture element supplies visibility, textContent and innerText.
const shownName = [true, 'Item', 'Item'];
const hiddenName = [false, 'private-fixture-detail', 'private-fixture-detail'];
const hiddenChild = [true, 'private-fixture-detail', ''];
const blankName = [true, ' ', '\u00a0\t'];
for (const trial of [1, 2]) {
  for (const [name, elements, records, snapshot] of [
    ['visible', [shownName], 1],
    ['hidden first', [hiddenName, shownName], 1],
    ['hidden last', [shownName, hiddenName], 1],
    ['hidden only', [hiddenName], null],
    ['empty list', [], null],
    ['blank and hidden', [blankName, hiddenName], 0],
    ['hidden child', [hiddenChild], 0],
    ['missing innerText', [[true, 'Item', null]], 0],
    ['multiple names', [shownName, blankName, hiddenChild, hiddenName, shownName], 2],
    ['hidden after wait', [shownName], 0, [hiddenName]],
    ['removed after wait', [shownName], 0, []],
    ['child hidden after wait', [shownName], 0, [hiddenChild]],
    ['replacement', [shownName], 1, [hiddenName, shownName]]
  ]) {
    test('S5.8 rendered / names / ' + trial + ' / ' + name, () => {
      const render = { trial, elements, snapshot };
      const { report, trace } = probe({ render, validHeadings: true }, false, 'CONTENT', records ? 0 : 1);
      const row = report.samples[trial];
      assert.equal(row.result, records === null ? 'TIMEOUT' : records ? 'CONTENT' : 'UNVERIFIED');
      assert.equal(row.records, records ?? 0);
      assert.equal(row.json_received, records === null ? undefined : true);
      assert.equal(report.samples.length, 9);
      assert.equal(trace.sent.length, 14);
    });
  }
}

for (const trial of [3, 8]) {
  const label = 'Synthetic fixture bypassed antibot challenge';
  const shown = [true, label, label];
  const hidden = [false, label, label];
  for (const [name, elements, records] of [
    ['visible', [shown], 1],
    ['hidden only', [hidden], 0],
    ['hidden child', [[true, label, 'Heading']], 0],
    ['mixed', [hidden, shown], 1],
    ['separate headings', [[true, label, 'Heading'], [true, 'Other', 'Other']], 0]
  ]) {
    test('S5.8 rendered / heading / ' + trial + ' / ' + name, () => {
      const render = { trial, elements };
      const { report } = probe({ render, validHeadings: true }, false, 'CONTENT', records ? 0 : 1);
      assert.equal(report.samples[trial].result, records ? 'CONTENT' : 'UNVERIFIED');
      assert.equal(report.samples[trial].records, records);
      assert.equal(report.samples.length, 9);
    });
  }
}

for (const [name, body, json] of [['malformed', '[', false], ['empty', '[]', false], ['valid', '[1]', true]]) {
  for (const [source, element, records] of [['visible', shownName, 1], ['hidden', hiddenChild, 0]]) {
    test('S5.8 rendered / JSON / ' + name + ' / ' + source, () => {
      const render = { trial: 1, elements: [element] };
      const ok = json && records > 0;
      const { row } = probe({ render, body, validHeadings: true }, false, 'CONTENT', ok ? 0 : 1);
      assert.equal(row.result, ok ? 'CONTENT' : 'UNVERIFIED');
      assert.equal(row.records, records);
      assert.equal(row.json_received, json);
    });
  }
}

for (const afterDom of [false, true]) {
  for (const [name, state, body, valid, read, elapsed] of [
    ['finished', {}, '[1]', true, true, 4500],
    ['invalid JSON', {}, '[', false, true, 4500],
    ['body rejected', {}, 'failed', false, true, 4500],
    ['failed with readable bytes', { failed: true }, '[1]', false, false, 4500],
    ['failed with pending body', { failed: true }, 'pending', false, false, 4500],
    ['without completion', { pending: true }, '[1]', false, false, 45000],
    ['unrelated completion', { unrelated: true }, '[1]', false, false, 45000],
    ['unrelated failure', { unrelated: true, failed: true }, '[1]', false, false, 45000]
  ]) {
    test('S5.8 transfer / ' + (afterDom ? 'late' : 'early') + ' / ' + name, () => {
      const transfer = { fetch: { ...state, afterDom } };
      const { row, trace } = probe({ transfer, body, validHeadings: true }, false, 'CONTENT', valid ? 0 : 1);
      assert.equal(row.records, 1);
      assert.equal(row.json_received, valid);
      assert.equal(row.result, valid ? 'CONTENT' : 'UNVERIFIED');
      assert.equal(row.elapsed_ms, elapsed);
      assert.deepEqual(trace.reads ?? [], read ? ['fetch'] : []);
    });
  }
}

for (const at of [44999, 45000, 45001]) {
  test('S5.8 transfer / deadline / ' + at, () => {
    const transfer = { fetch: { afterDom: true, at } };
    const valid = at < 45000;
    const { trace, row } = probe({ transfer, validHeadings: true }, false, 'CONTENT', valid ? 0 : 1);
    assert.equal(row.elapsed_ms, at);
    assert.equal(row.json_received, valid);
    assert.deepEqual(trace.reads ?? [], valid ? ['fetch'] : []);
  });
}

for (const [name, fetch, xhr, reads, valid] of [
  ['both failed', { failed: true }, { failed: true, afterDom: true }, [], false],
  ['second succeeds', { failed: true }, { afterDom: true }, ['xhr'], true],
  ['first succeeds', { afterDom: true }, { failed: true }, ['fetch'], true],
  ['first pending', { pending: true }, {}, ['xhr'], true],
  ['second pending', {}, { pending: true }, ['fetch'], true],
  ['failed and empty', { failed: true }, { body: '[]' }, ['xhr'], false]
]) {
  test('S5.8 transfer / pair / ' + name, () => {
    const { row, trace } = probe({ transfer: { fetch, xhr }, validHeadings: true }, false, 'CONTENT', valid ? 0 : 1);
    assert.equal(row.result, valid ? 'CONTENT' : 'UNVERIFIED');
    assert.equal(row.json_received, valid);
    assert.equal(row.elapsed_ms, 6000);
    assert.deepEqual(trace.reads ?? [], reads);
  });
}

for (const [name, options, expected] of [
  ['wrong type', { mime: 'text/plain' }, 'UNVERIFIED'],
  ['marked', { apiChallenge: true }, 'CHALLENGE'],
  ['refusal', { phase: 'headers', statuses: [403] }, 'DENIED'],
  ['limit', { phase: 'headers', statuses: [429] }, 'RATE_LIMITED']
]) {
  test('S5.8 transfer / stop / ' + name, () => {
    const { row, trace } = probe({ ...options, transfer: { fetch: { pending: true } } });
    assert.equal(row.result, expected);
    assert.equal(row.elapsed_ms, 4500);
    assert.equal(trace.reads, undefined);
  });
}

test('S5.8 inventory / one resolver for both browsers', () => {
  const { trace, report } = probe({ inventory: {}, validHeadings: true }, false, 'CONTENT', 0);
  assert.equal(trace.resolvers, 1);
  assert.equal(trace.launches, 8);
  assert.equal(trace.navigations, 8);
  assert.ok(report.samples.every(row => row.browser_check_failed === undefined));
});

for (const backend of ['chromium', 'camoufox']) {
  test('S5.8 inventory / preflight / ' + backend, () => {
    const dir = mkdtempSync(join(tmpdir(), 's58-inventory-'));
    try {
      const p = command(dir, join(dir, 'report.json'), { inventory: { stage: 'preflight', backend } });
      assert.equal(p.status, 2);
      assert.match(p.stderr, /Practice network probe failed/);
      assert.deepEqual(JSON.parse(p.stdout).sent, []);
      assert.deepEqual(readdirSync(dir), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('S5.8 inventory / before first launch / ' + backend, () => {
    const { trace, row, report } = probe({ inventory: { stage: 'home', backend } });
    assert.equal(trace.launches, undefined);
    assert.equal(trace.sent.length, 2);
    assert.equal(report.samples.length, 2);
    assert.equal(row.result, 'PROBE_ERROR');
    assert.equal(row.browser_check_failed, backend);
  });

  for (const trial of [1, 2, 8]) {
    for (const stage of ['launch', 'setup', 'content', 'close', 'cleanup']) {
      test('S5.8 inventory / ' + stage + ' / ' + trial + ' / ' + backend, () => {
        const { trace, report } = probe({ inventory: { backend, stage, trial }, validHeadings: true });
        const row = report.samples[trial];
        assert.equal(report.samples.length, trial + 1);
        assert.ok(report.samples.slice(0, trial).every(sample => sample.result === 'CONTENT'));
        assert.equal(trace.launches, trial);
        assert.equal(trace.configured ?? 0, stage === 'launch' ? trial - 1 : trial);
        assert.equal(trace.navigations ?? 0, ['launch', 'setup'].includes(stage) ? trial - 1 : trial);
        assert.equal(row.result, 'PROBE_ERROR');
        assert.equal(row.browser_check_failed, backend);
        assert.equal(row.cleanup_failed, undefined);
      });
    }
  }
}

for (const [name, options, result] of [
  ['rate', { phase: 'close', statuses: [429] }, 'RATE_LIMITED'],
  ['auth', { navigation: 401 }, 'AUTH_REQUIRED'],
  ['denial', { navigation: 403 }, 'DENIED'],
  ['transport', { rejection: 'once' }, 'TLS_ERROR'],
  ['timeout', { navigation: 200 }, 'TIMEOUT'],
  ['error page', { documentStatus: 503 }, 'HTTP_ERROR'],
  ['challenge', { apiChallenge: true }, 'CHALLENGE'],
  ['empty', { body: '[]' }, 'UNVERIFIED'],
  ['close failure', { closeError: true }, 'PROBE_ERROR'],
  ['remove failure', { removeError: true }, 'PROBE_ERROR']
]) {
  test('S5.8 inventory / concurrent failure / ' + name, () => {
    const { row, report } = probe({ inventory: { stage: 'close', backend: 'camoufox' }, ...options });
    assert.equal(row.result, result);
    assert.equal(row.browser_check_failed, 'camoufox');
    assert.equal(!!row.cleanup_failed, !!(options.closeError || options.removeError));
    assert.equal(report.samples.length, 2);
  });
}

for (const target of [1, 2, 7]) {
  for (const cost of [19999, 20000, 20001]) {
    test('S5.8 deadlines / launch / ' + target + ' / ' + cost, () => {
      const ok = cost < 20000;
      const setup = target === 1 ? { page: 14000, navigationEnd: 44999 } : undefined;
      const { trace, report } = probe({ launch: { target, cost }, setup, validHeadings: true }, false, 'CONTENT', ok ? 0 : 1);
      const row = report.samples[target];
      assert.equal(trace.launchTimeout, 20000);
      assert.equal(trace.launchClosed, 1);
      assert.equal(!!trace.navigated, ok);
      assert.equal(row.result, ok ? 'CONTENT' : 'TIMEOUT');
      assert.equal(row.http, ok ? 200 : undefined);
      if (setup && ok) assert.equal(row.elapsed_ms, cost + 44999);
      assert.equal(row.cleanup_failed, undefined);
      assert.equal(report.samples.length, 9);
    });
  }
  for (const wait of ['pending', 'resolve', 'reject']) {
    test('S5.8 deadlines / no launch reply / ' + target + ' / ' + wait, () => {
      const { trace, report } = probe({ launch: { target, wait }, validHeadings: true });
      const row = report.samples[target];
      assert.equal(row.result, 'TIMEOUT');
      assert.equal(row.elapsed_ms, 20000);
      assert.equal(row.cleanup_failed, true);
      assert.equal(trace.navigated, undefined);
      assert.equal(trace.launchClosed ?? 0, wait === 'resolve' ? 1 : 0);
      assert.equal(report.samples.length, target + 1);
    });
  }
}

for (const fault of ['closeError', 'closePending', 'removeError']) {
  test('S5.8 deadlines / launch cleanup / ' + fault, () => {
    const { trace, row, report } = probe({ launch: { target: 1, cost: 20000 }, [fault]: true });
    assert.equal(row.result, 'TIMEOUT');
    assert.equal(row.cleanup_failed, true);
    assert.equal(trace.launchClosed, 1);
    assert.equal(trace.sent.length, 2);
    assert.equal(report.samples.length, 2);
  });
}

for (const page of [0, 1234, 9999, 14000]) {
  for (const offset of [-1, 0, 1]) {
    test('S5.8 deadlines / navigation / ' + page + ' / ' + offset, () => {
      const navigationEnd = Math.min(45000, page + 35000) + offset;
      const ok = offset < 0;
      const setup = { page, navigationEnd, extra: true };
      const { trace, row } = probe({ setup, validHeadings: true }, false, 'CONTENT', ok ? 0 : 1);
      assert.equal(trace.navigationTimeout, Math.min(35000, 45000 - page));
      assert.equal(trace.extra, ok);
      assert.equal(trace.nameTimeout, ok ? 45000 - navigationEnd : undefined);
      assert.equal(row.http, 200);
      assert.equal(row.result, ok ? 'CONTENT' : 'TIMEOUT');
      assert.equal(row.records, ok ? 1 : 0);
    });
  }
}

test('S5.8 deadlines / queue wakes after navigation deadline', () => {
  const { trace, row } = probe({ setup: { navigationEnd: 34000, extra: 'queue' } });
  assert.equal(trace.initial, true);
  assert.equal(trace.extra, false);
  assert.equal(row.result, 'TIMEOUT');
  assert.equal(trace.nameTimeout, undefined);
});

test('S5.8 deadlines / timely navigation leaves time for later requests', () => {
  const setup = { navigationEnd: 34999, after: 37000 };
  const { trace, row } = probe({ setup, validHeadings: true }, false, 'CONTENT', 0);
  assert.equal(trace.after, true);
  assert.equal(row.result, 'CONTENT');
});

for (const [status, marker, failure, stop] of [
  [401, false, 'AUTH_REQUIRED', 401],
  [403, false, 'DENIED', 403],
  [403, ['challenge', 'other'], 'DENIED', 403],
  [407, true, 'PROBE_ERROR', 407],
  [429, false, 'RATE_LIMITED', 429],
  [503, false, 'HTTP_ERROR'],
  [403, true, 'CHALLENGE'],
  [200, true, 'CHALLENGE'],
  [200, false, 'TIMEOUT']
]) {
  for (const [mode, event, end, at] of [
    ['reply', 'omit', 'return', 35000],
    ['late reply', 'omit', 'return', 35001],
    ['event on close', 'close', 'timeout'],
    ['reply on close', 'omit', 'close']
  ]) {
    test('S5.8 evidence / ' + mode + ' / ' + status + ' / ' + failure + ' / ' + !!marker, () => {
      const during = { status, marker, event, end, at };
      const setup = end === 'close' ? { socket: 44950 } : undefined;
      const { row, report, trace } = probe({ during, setup, validHeadings: true });
      assert.equal(row.result, failure);
      assert.equal(row.http, end === 'return' ? status : undefined);
      assert.equal(row.observed_http, end === 'return' ? undefined : status);
      assert.equal(row.stop_http, stop);
      assert.equal(!!row.challenge_observed, !!marker);
      assert.equal(!!row.rate_limited, status === 429);
      assert.equal(row.records, 0);
      assert.equal(report.samples.length, stop ? 2 : 9);
      assert.equal(trace.closed, stop ? 1 : 8);
      if (stop) assert.equal(trace.sent.length, 3);
    });
  }
}

for (const [name, during, result, stop, seen] of [
  ['single read', { status: 200, singleRead: true, end: 'return' }, 'UNVERIFIED'],
  ['reply only', { status: 401, event: 'omit', end: 'return' }, 'AUTH_REQUIRED', 401],
  ['first refusal', { status: 403, substatus: 401, event: 'omit', end: 'return' }, 'AUTH_REQUIRED', 401],
  ['reply rate limit', { status: 429, substatus: 401, event: 'omit', end: 'return' }, 'RATE_LIMITED', 429],
  ['late limit', { status: 401, event: 'omit', end: 'return', lateLimit: true }, 'RATE_LIMITED', 429],
  ['close limit', { status: 403, event: 'close', end: 'timeout', lateLimit: true }, 'RATE_LIMITED', 429, 403],
  ['transport error', { status: 503, event: 'close', end: 'once' }, 'TLS_ERROR', undefined, 503],
  ['unrelated error', { status: 503, event: 'close', end: 'timeout', unrelated: true }, 'TIMEOUT'],
  ['unrelated limit', { status: 429, event: 'close', end: 'timeout', unrelated: true }, 'RATE_LIMITED', 429]
]) {
  test('S5.8 evidence / ' + name, () => {
    const { row, report, trace } = probe({ during, validHeadings: true });
    assert.equal(row.result, result);
    assert.equal(row.stop_http, stop);
    assert.equal(row.http, during.end === 'return' ? during.status : undefined);
    assert.equal(row.observed_http, seen);
    assert.equal(report.samples.length, stop ? 2 : 9);
    if (during.singleRead) assert.equal(trace.headerReads, 1);
    if (during.end === 'once') assert.equal(trace.diagnosticReads, 1);
  });
}

for (const [status, marker, result] of [
  [401, false, 'AUTH_REQUIRED'], [429, false, 'RATE_LIMITED'],
  [503, false, 'HTTP_ERROR'], [403, true, 'CHALLENGE'], [200, true, 'CHALLENGE']
]) {
  test('S5.8 deadlines / known outcome / ' + status, () => {
    const { row } = probe({ during: { status, marker, at: 35001, end: 'return' } });
    assert.equal(row.http, status);
    assert.equal(row.result, result);
  });
}

for (const [status, marker] of [[503, false], [403, true]]) {
  for (const lateLimit of [false, true]) {
    test('S5.8 deadlines / transport error / ' + status + ' / late limit ' + lateLimit, () => {
      const during = { status, marker, end: 'once', lateLimit };
      const { trace, row, report } = probe({ during, closeError: true });
      assert.equal(trace.diagnosticReads, 1);
      assert.equal(row.observed_http, status);
      assert.equal(row.result, lateLimit ? 'RATE_LIMITED' : 'TLS_ERROR');
      assert.equal(row.cleanup_failed, true);
      assert.equal(report.samples.length, 2);
    });
  }
}

for (const [status, result] of [[401, 'AUTH_REQUIRED'], [403, 'DENIED'], [407, 'PROBE_ERROR'], [429, 'RATE_LIMITED']]) {
  for (const source of ['document', 'script']) {
    for (const end of ['pending', 'return', 'late']) {
      test('S5.8 navigation / ' + source + ' / ' + status + ' / ' + end, () => {
        const during = source === 'document' ? { status, end } : { status: 200, substatus: status, end };
        const { row, trace, report } = probe({ during, validHeadings: true });
        assert.equal(report.samples.length, 2);
        assert.equal(row.stop_http, status);
        assert.equal(row.result, result);
        assert.equal(row.http, end === 'return' ? during.status : undefined);
        assert.equal(row.observed_http, end === 'return' ? undefined : during.status);
        assert.equal(row.elapsed_ms, source === 'document' ? 1500 : 3000);
        assert.equal(trace.sent.length, source === 'document' ? 3 : 4);
        if (end === 'late') assert.equal(trace.late, true);
      });
    }
  }
}

for (const [name, status, marker, expected] of [
  ['error', 503, false, 'HTTP_ERROR'],
  ['marked error', 403, true, 'CHALLENGE'],
  ['marked OK', 200, true, 'CHALLENGE']
]) {
  for (const end of ['pending', 'timeout', 'return']) {
    test('S5.8 navigation / ' + name + ' / ' + end, () => {
      const { row, trace, report } = probe({ during: { status, marker, end, more: true }, validHeadings: true });
      assert.equal(row.result, expected);
      assert.equal(row.stop_http, undefined);
      assert.equal(row.http, end === 'return' ? status : undefined);
      assert.equal(row.observed_http, end === 'return' ? undefined : status);
      assert.equal(trace.more, false);
      assert.equal(row.records, 0);
      assert.equal(report.samples.length, 9);
    });
  }
}

for (const [name, during, result, observed] of [
  ['OK then timeout', { status: 200, end: 'timeout' }, 'TIMEOUT', 200],
  ['unrelated response', { status: 503, unrelated: true, end: 'timeout' }, 'TIMEOUT', undefined],
  ['transport error', { status: 503, end: 'error' }, 'PROBE_ERROR', 503],
  ['script error', { status: 200, substatus: 503, end: 'timeout' }, 'TIMEOUT', 200],
  ['limit during close', { status: 200, substatus: 401, lateLimit: true }, 'RATE_LIMITED', 200]
]) {
  test('S5.8 navigation / ' + name, () => {
    const { row, report } = probe({ during, validHeadings: true });
    assert.equal(row.http, undefined);
    assert.equal(row.observed_http, observed);
    assert.equal(row.result, result);
    assert.equal(row.stop_http, during.lateLimit ? 429 : undefined);
    assert.equal(report.samples.length, result === 'TIMEOUT' ? 9 : 2);
  });
}

for (const stage of ['navigation', 'selector']) {
  test('S5.8 navigation / unresponsive driver / ' + stage, () => {
    const options = stage === 'navigation'
      ? { setup: { socket: 44950 }, during: { noResponse: true } }
      : { pendingSelector: true };
    const { row, trace, report } = probe({ ...options, validHeadings: true });
    assert.equal(row.result, 'TIMEOUT');
    assert.equal(row.records, 0);
    assert.equal(report.samples.length, 9);
    if (stage === 'navigation') assert.equal(trace.navigationTimeout, 50);
    else assert.equal(row.elapsed_ms, 45000);
  });
}

const stages = ['page', 'socket', 'http'];
for (const [i, stage] of stages.entries()) {
  for (const [name, setup, result] of [
    ['pending', { hold: stage }, 'TIMEOUT'],
    ['at deadline', { [stage]: 45000 }, 'TIMEOUT'],
    ['late', { [stage]: 45001 }, 'TIMEOUT'],
    ['rejected', { fail: stage }, 'PROBE_ERROR']
  ]) {
    test('S5.8 setup / ' + stage + ' / ' + name, () => {
      const { row, trace } = probe({ setup, validHeadings: true });
      assert.equal(row.result, result);
      assert.equal(row.records, 0);
      assert.equal(trace.navigationTimeout, undefined);
      assert.deepEqual(trace.steps, stages.slice(0, i + 1));
      assert.equal(trace.closed, result === 'TIMEOUT' ? 8 : 1);
      if (result === 'TIMEOUT') assert.equal(row.elapsed_ms, name === 'late' ? 45001 : 45000);
    });
  }
  test('S5.8 setup / ' + stage + ' / pending and close failed', () => {
    const { row, trace } = probe({ setup: { hold: stage }, closeError: true });
    assert.equal(row.result, 'TIMEOUT');
    assert.equal(row.cleanup_failed, true);
    assert.equal(trace.closed, 1);
    assert.equal(trace.sent.length, 2);
  });
}

for (const [name, setup, timeout] of [
  ['existing page', { existing: true, page: 50000 }, 35000],
  ['new page', {}, 35000],
  ['before cap', { page: 9999 }, 35000],
  ['at cap', { socket: 10000 }, 35000],
  ['after cap', { http: 10001 }, 34999],
  ['shared', { page: 12000, socket: 6000, http: 7000 }, 20000],
  ['one millisecond', { page: 14999, socket: 15000, http: 15000 }, 1]
]) {
  test('S5.8 setup / navigation / ' + name, () => {
    const { row, trace } = probe({ setup: { ...setup, navigationTimeout: true }, validHeadings: true });
    assert.deepEqual(trace.steps, setup.existing ? stages.slice(1) : stages);
    assert.equal(trace.navigationTimeout, timeout);
    assert.equal(row.result, 'TIMEOUT');
    assert.equal(row.elapsed_ms, Math.min(45000, 35000 + (setup.existing ? 0 : setup.page ?? 0) +
      (setup.socket ?? 0) + (setup.http ?? 0)));
  });
}

for (const [name, setup, last] of [
  ['socket', { page: 23000, socket: 22000 }, 'socket'],
  ['http', { page: 17000, socket: 12000, http: 16000 }, 'http'],
  ['existing', { existing: true, socket: 26000, http: 19000 }, 'http']
]) {
  test('S5.8 setup / accumulated / ' + name, () => {
    const { row, trace } = probe({ setup, validHeadings: true });
    assert.equal(row.result, 'TIMEOUT');
    assert.equal(trace.steps.at(-1), last);
    assert.equal(trace.navigationTimeout, undefined);
  });
}

for (const navigationEnd of [44999, 45000, 45001]) {
  test('S5.8 setup / navigation end / ' + navigationEnd, () => {
    const ok = navigationEnd < 45000;
    const { trace, row } = probe({ setup: { page: 14000, navigationEnd }, validHeadings: true },
      false, 'CONTENT', ok ? 0 : 1);
    assert.equal(trace.nameTimeout, ok ? 1 : undefined);
    assert.equal(row.result, ok ? 'CONTENT' : 'TIMEOUT');
    assert.equal(row.records, ok ? 1 : 0);
  });
}

test('S5.8 setup / request before navigation', () => {
  const { trace, row } = probe({ setup: { premature: true }, validHeadings: true }, false, 'CONTENT', 0);
  assert.equal(trace.premature, false);
  assert.equal(trace.aborted, 1);
  assert.equal(trace.sent.length, 14);
  assert.equal(row.result, 'CONTENT');
});

for (const stage of ['robotsTiming', 'homeTiming']) {
  for (const [name, timing, ok] of [
    ['headers pending', { pending: 'headers' }],
    ['body pending', { pending: 'body' }],
    ['headers before', { headers: 19999 }, true],
    ['headers at', { headers: 20000 }],
    ['headers late', { headers: 20001 }],
    ['body before', { headers: 12000, body: 7999 }, true],
    ['body at', { headers: 12000, body: 8000 }],
    ['body late', { headers: 12000, body: 8001 }]
  ]) {
    test('S5.8 lifecycle / ' + stage + ' / ' + name, () => {
      const home = stage === 'homeTiming';
      const result = probe({ validHeadings: true, [stage]: { ...timing, track: home } },
        !home && !ok, ok ? 'CONTENT' : 'TIMEOUT', ok ? 0 : home ? 1 : 2);
      if (!home && !ok) return;
      const { report, trace } = result;
      assert.equal(report.samples.length, ok ? 9 : 1);
      if (home) {
        assert.equal(report.samples[0].http, timing.pending === 'headers' ? 0 : 200);
        assert.equal(trace.cancelled, true);
        assert.equal(!!trace.read, timing.pending !== 'headers' && !(timing.headers >= 20000));
      }
    });
  }
}

for (const [name, timing, http, expected] of [
  ['connect', { fetchError: 'ConnectTimeout' }, 0, 'TIMEOUT'],
  ['transport', { fetchError: 'ConnectError' }, 0, 'PROBE_ERROR'],
  ['read', { readError: 'ReadTimeout' }, 200, 'TIMEOUT'],
  ['decode', { readError: 'DecodingError' }, 200, 'PROBE_ERROR']
]) {
  test('S5.8 lifecycle / home / ' + name, () => {
    const { report, trace } = probe({ homeTiming: timing }, false, expected);
    assert.equal(report.samples[0].http, http);
    assert.equal(trace.sent.length, 2);
  });
}

test('S5.8 lifecycle / late refusal', () => {
  const { trace } = probe({ homeTiming: { headers: 20001, track: true }, homeStatus: 429 }, false, 'RATE_LIMITED');
  assert.equal(trace.cancelled, true);
  assert.equal(trace.read, undefined);
});

for (const [name, policy, ok] of [
  ['markup', '<!doctype html><title>Unavailable</title>'],
  ['leading comment', '# cache\n  <html>Unavailable</html>'],
  ['mixed', 'User-agent: *\rAllow: /\r\t<main>Maintenance</main>'],
  ['comment only', '# <html> is not a rule', true],
  ['empty', '', true],
  ['literal in rule', 'User-agent: *\nDisallow: /a<b', true],
  ['denied', 'User-agent: *\nDisallow: /javascript-rendering']
]) {
  test('S5.8 lifecycle / policy / ' + name, () => {
    probe({ policy, validHeadings: true }, !ok, 'CONTENT', ok ? 0 : 2);
  });
}

for (const [name, fragment, ok] of [
  ['title', '<title>Just a moment...</title>'],
  ['form', '<form id="challenge-form"></form>'],
  ['stage', '<div id="cf-challenge-stage"></div>'],
  ['inert', '<template><form id="challenge-form"></form></template>', true],
  ['literal', '<script>const example = "cf-challenge-stage";</script>', true]
]) {
  test('S5.8 lifecycle / home markup / ' + name, () => {
    const { trace } = probe({ html: fragment + heading + exercise, validHeadings: true },
      false, ok ? 'CONTENT' : 'CHALLENGE', ok ? 0 : 1);
    assert.equal(trace.sent.length, ok ? 14 : 2);
  });
}

for (const [name, options, expected] of [
  ['before', { closeTime: 19999 }, 'CONTENT'],
  ['at', { closeTime: 20000 }, 'PROBE_ERROR'],
  ['late', { closeTime: 20001 }, 'PROBE_ERROR'],
  ['pending', { closePending: true }, 'PROBE_ERROR'],
  ['pending after refusal', { closePending: true, phase: 'close', statuses: [429] }, 'RATE_LIMITED'],
  ['pending after timeout', { closePending: true, stalledText: 'names' }, 'TIMEOUT']
]) {
  test('S5.8 lifecycle / close / ' + name, () => {
    const ok = expected === 'CONTENT';
    const { report, row } = probe({ ...options, validHeadings: true }, false, 'CONTENT', ok ? 0 : 1);
    assert.equal(row.result, expected);
    assert.equal(!!row.cleanup_failed, !ok);
    assert.equal(report.samples.length, ok ? 9 : 2);
  });
}

test('S5.8 lifecycle / unfinished publication', () => {
  const dir = mkdtempSync(join(tmpdir(), 's58-output-'));
  try {
    const path = join(dir, 'report.json');
    const p = command(dir, path, { validHeadings: true, fault: 'unfinished' });
    assert.equal(p.status, 2);
    assert.ok(!readdirSync(dir).includes('report.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// All other samples succeed, so accepting ambiguous headers also flips the exit code.
for (const [name, header, type, marker] of [
  ['robots', 'robotsMime', 'text/plain', 'robotsChallenge'],
  ['home', 'homeMime', 'text/html', 'homeChallenge'],
  ['product', 'mime', 'application/json', 'apiChallenge']
]) {
  for (const [label, options, expected] of [
    ['two types', { [header]: type + '; charset=utf-8, text/html' }, 'UNVERIFIED'],
    ['unclosed quote', { [header]: type + '; profile="one, text/html' }, 'UNVERIFIED'],
    ['quoted comma', { [header]: type + '; profile="one\\",two"' }, 'CONTENT'],
    ['two markers', { [marker]: ['challenge', 'CHALLENGE'] }, 'CHALLENGE'],
    ['marker last', { [marker]: ['other', ' Challenge '] }, 'CHALLENGE'],
    ['marker first', { [marker]: ['Challenge', 'other'] }, 'CHALLENGE'],
    ['different tokens', { [marker]: ['prechallenge', 'challenge-extra'] }, 'CONTENT']
  ]) {
    test('S5.8 classification / ' + name + ' / ' + label, () => {
      const success = expected === 'CONTENT';
      const preflight = name === 'robots' && !success;
      const result = probe({ validHeadings: true, ...options }, preflight,
        name === 'home' ? expected : 'CONTENT', preflight ? 2 : success ? 0 : 1);
      if (preflight) return;
      const { report, row } = result;
      assert.equal(report.samples.length, name === 'home' && !success ? 1 : 9);
      if (success) assert.ok(report.samples.every(sample => sample.result === 'CONTENT'));
      if (name === 'product') {
        assert.equal(row.result, expected);
        assert.equal(row.json_received, success);
        assert.equal(!!row.challenge_observed, expected === 'CHALLENGE');
      }
    });
  }
}

for (const [name, options, expected] of [
  ['text timeout', { stalledText: 'names' }, 'TIMEOUT'],
  ['unsuccessful status', { documentStatus: 503 }, 'HTTP_ERROR'],
  ['empty body', { body: '[]' }, 'UNVERIFIED'],
  ['marked document', { documentStatus: 403, documentMarkers: true }, 'CHALLENGE'],
  ['marked product', { apiChallenge: true }, 'CHALLENGE']
]) {
  for (const failure of ['closeError', 'removeError']) {
    test('S5.8 classification / ' + name + ' / ' + failure, () => {
      const { report, row } = probe({ ...options, [failure]: true });
      assert.equal(report.samples.length, 2);
      assert.equal(row.cleanup_failed, true);
      assert.equal(row.result, expected);
    });
  }
}

for (const [name, status, flag, expected] of [
  ['auth', 401, true, 'AUTH_REQUIRED'],
  ['proxy', 407, true, 'PROBE_ERROR'],
  ['limit', 429, true, 'RATE_LIMITED'],
  ['mixed refusal', 403, ['challenge', 'other'], 'DENIED'],
  ['duplicate challenge', 403, ['challenge', 'CHALLENGE'], 'CHALLENGE']
]) {
  test('S5.8 classification / marked / ' + name, () => {
    const { report, row } = probe({ phase: 'close', statuses: [status], flagged: flag });
    const stop = expected !== 'CHALLENGE';
    assert.equal(row.challenge_observed, true);
    assert.equal(row.stop_http, stop ? status : undefined);
    assert.equal(row.result, expected);
    assert.equal(report.samples.length, stop ? 2 : 9);
  });
}

for (const rejection of ['name', 'message', 'once']) {
  test('S5.8 classification / rejection / ' + rejection, () => {
    const { report, row } = probe({ rejection, closeError: true });
    assert.equal(report.samples.length, 2);
    assert.equal(row.cleanup_failed, true);
    assert.equal(row.result, rejection === 'once' ? 'TLS_ERROR' : 'PROBE_ERROR');
  });
}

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

const remoteBase = '<base href="https://else.invalid/">';
const localBase = '<base href="/">';
const exerciseBase = '<base href="/javascript-rendering">';
const linkTo = href => '<a href="' + href + '">Exercise</a>';
for (const [name, fragment, valid = false] of [
  ['leading NBSP', linkTo('&nbsp;/javascript-rendering')],
  ['trailing NBSP', linkTo('/javascript-rendering&nbsp;')],
  ['literal NBSP', linkTo('/javascript-rendering\u00a0')],
  ['em space', linkTo('&emsp;/javascript-rendering')],
  ['line separator', linkTo('/javascript-rendering&#x2028;')],
  ['byte order mark', linkTo('&#xfeff;/javascript-rendering')],
  ['ideographic space', linkTo('/javascript-rendering\u3000')],
  ['absolute path suffix', linkTo('https://www.scrapingcourse.com/javascript-rendering&#8239;')],
  ['encoded suffix', linkTo('/javascript-rendering%C2%A0')],
  ['before fragment', linkTo('/javascript-rendering&nbsp;#part')],
  ['after fragment', linkTo('/javascript-rendering#part&nbsp;'), true],
  ['ASCII padding', linkTo(' \t/javascript-rendering\n '), true],
  ['control padding', linkTo('&#1;/javascript-rendering&#31;'), true],
  ['interior tab', linkTo('/javascript-&#9;rendering'), true],
  ['empty with base', exerciseBase + linkTo('')],
  ['spaces with base', exerciseBase + linkTo('  ')],
  ['controls with base', exerciseBase + linkTo('&#1;&#31;')],
  ['bad then good', linkTo('/javascript-rendering&nbsp;') + exercise, true],
  ['SVG anchor', '<svg>' + exercise + '</svg>'],
  ['SVG xlink', '<svg><a xlink:href="/javascript-rendering">Exercise</a></svg>'],
  ['SVG conflicting href', '<svg><a href="/other" xlink:href="/javascript-rendering">Exercise</a></svg>'],
  ['MathML anchor', '<math>' + exercise + '</math>'],
  ['SVG then HTML', '<svg>' + exercise + '</svg>' + exercise, true],
  ['HTML inside SVG', '<svg><foreignObject>' + exercise + '</foreignObject></svg>', true],
  ['HTML inside MathML', '<math><mtext>' + exercise + '</mtext></math>', true],
  ['SVG base only', '<svg>' + remoteBase + '</svg>' + exercise, true],
  ['MathML base only', '<math>' + remoteBase + '</math>' + exercise, true],
  ['SVG before HTML base', '<svg>' + localBase + '</svg>' + remoteBase + exercise],
  ['MathML before HTML base', '<math>' + localBase + '</math>' + remoteBase + exercise],
  ['HTML base inside SVG', '<svg><foreignObject>' + remoteBase + '</foreignObject></svg>' + exercise],
  ['first HTML base', remoteBase + localBase + exercise],
  ['base without href', '<base target="_self">' + remoteBase + exercise],
  ['invalid HTML base', '<base href="http://[">' + exercise],
  ['template base', '<template>' + remoteBase + '</template>' + exercise, true]
]) {
  test('S5.8 link / ' + name, () => {
    const { report, trace } = probe({ html: heading + fragment, validHeadings: true },
      false, valid ? 'CONTENT' : 'UNVERIFIED', valid ? 0 : 1);
    assert.equal(report.samples.length, valid ? 9 : 1);
    assert.equal(trace.sent.length, valid ? 14 : 2);
    assert.equal(trace.closed, valid ? 8 : 0);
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

for (const [name, options, valid] of [
  ['in flight', { late: true }, true],
  ['failed before headers', { late: 'failed' }, false],
  ['late wrong type', { late: true, mime: 'text/plain' }, false],
  ['late malformed body', { late: true, body: '[' }, false],
  ['unrelated response', { late: true, unrouted: true }, false],
  ['second beats pending', { body: 'pending', secondBody: '[1]' }, true],
  ['second after failure', { body: 'failed', secondBody: '{"item":1}' }, true],
  ['second also invalid', { body: '[]', secondBody: 'null' }, false],
  ['failure after success', { body: '[1]', secondBody: 'failed' }, true]
]) {
  test('S5.8 timing / ' + name, () => {
    const { row } = probe(options);
    assert.equal(row.json_received, valid);
    assert.equal(row.result, valid ? 'CONTENT' : 'UNVERIFIED');
    if (!options.unrouted) assert.ok(row.elapsed_ms < 45000);
  });
}

for (const stage of ['headersAt', 'bodyAt']) {
  for (const at of [44999, 45000, 45001]) {
    test('S5.8 timing / ' + stage + ' / ' + at, () => {
      const { row } = probe({ late: true, [stage]: at });
      assert.equal(row.json_received, at < 45000);
      assert.equal(row.result, at < 45000 ? 'CONTENT' : 'UNVERIFIED');
    });
  }
}

for (const name of ['otherNavigation', 'otherUrl']) {
  test('S5.8 timing / ' + name, () => {
    const { row } = probe({ [name]: true });
    assert.equal(row.http, 200);
    assert.equal(row.result, 'UNVERIFIED');
    assert.equal(row.records, 0);
  });
}

test('S5.8 timing / initial document only', () => {
  const { trace } = probe({ repeatDocument: true });
  assert.equal(trace.aborted, 7);
  assert.equal(trace.sent.length, 14);
});

for (const delay of [0, 3, 10]) {
  for (const queued of [1, 2]) {
    test('S5.8 timing / cancel queued / ' + delay + ' / ' + queued, () => {
      const { trace, report } = probe({ delay, queued });
      assert.equal(trace.aborted, queued);
      assert.equal(trace.sent.length, 14);
      assert.equal(trace.sent[5] - trace.sent[4], report.min_interval_ms);
    });
  }
}

for (const [stalledText, index] of [['names', 1], ['heading', 3]]) {
  test('S5.8 timing / stalled ' + stalledText, () => {
    const { report, trace } = probe({ stalledText });
    const row = report.samples[index];
    assert.equal(row.result, 'TIMEOUT');
    assert.equal(row.elapsed_ms, 45000);
    assert.equal(row.records, 0);
    assert.equal(trace.closed, 8);
  });
}

for (const [status, result] of [[401, 'AUTH_REQUIRED'], [403, 'DENIED'], [407, 'PROBE_ERROR'], [429, 'RATE_LIMITED']]) {
  for (const phase of ['dom', 'texts', 'headers', 'body']) {
    test('S5.8 timing / refusal / ' + status + ' / ' + phase, () => {
      const { trace, report, row } = probe({ phase, statuses: [status] });
      assert.equal(report.samples.length, 2);
      assert.equal(row.stop_http, status);
      assert.equal(row.result, result);
      assert.equal(trace.readAfterStop, undefined);
      assert.equal(trace.sent.length, 5);
      assert.equal(row.elapsed_ms, 4500);
    });
  }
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
