import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { load } from 'cheerio';
import { fixture, source } from '../../tests/fixture.mjs';
import { collect, hash } from '../../dist/index.js';
import { checkRules, checkExercises, permission, policyEntry, unrenderedAuthors, verifyResponse } from '../../scripts/practice-permission.mjs';
import { compareJournal, checkRateLimit, evaluateSamples, inspectSample, stop } from '../../scripts/practice-evidence.mjs';
import { PracticeFiles } from '../../scripts/practice-files.mjs';
import { configuration, content as orderedContent, legacyConfiguration, legacyContent as content,
  modes, plan, targets } from '../../scripts/practice-source.mjs';

test('A07 stops after one refused preflight and logs only bounded diagnostics', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request'); });
  const headers = { location: 'https://private.invalid', 'content-type': 'text/plain' };
  for (const [response, reason] of [
    ...[301, 307, 401, 403, 429].map(status => [new Response('private', { status, headers }), 'HTTP ' + status]),
    [new Response('private', { headers: { 'cf-mitigated': 'private' } }), 'HTTP 200 challenge'],
    [new Error('private', { cause: { code: 'ECONNRESET' } }), 'ECONNRESET'],
    [new Error('private', { cause: { code: 'PRIVATE' } }), 'transport'],
    [new DOMException('private', 'TimeoutError'), 'timeout'],
  ]) {
    request.mock.resetCalls();
    log.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => {
      if (response instanceof Response) return response;
      throw response;
    });
    const dir = mkdtempSync(join(root, 'attempt-'));
    await assert.rejects(permission(dir, { live: true }));
    assert.equal(request.mock.callCount(), 1);
    assert.deepEqual(log.mock.calls.map(call => call.arguments.join(' ')), ['preflight catalog-rules ' + reason]);
    assert.equal(request.mock.calls[0].arguments[1].redirect, 'manual');
    if (response instanceof Response) assert.equal(response.bodyUsed, true);
  }
});

test('A07 bounds stalled preflight headers, bodies and cancellation with one deadline', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-deadline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected follow-up'); });
  const pending = new Promise(() => {});
  for (const stage of ['headers', 'body', 'refusal']) {
    let cancelled = false, outcome;
    request.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => {
      if (stage === 'headers') return pending;
      t.mock.timers.tick(15000);
      return new Response(new ReadableStream({
        pull() { return pending; },
        cancel() { cancelled = true; return pending; },
      }), { status: stage === 'refusal' ? 403 : 404 });
    });
    const attempt = permission(mkdtempSync(join(root, 'attempt-')), { live: true })
      .catch(error => { outcome = error; });
    await turn();
    if (stage !== 'refusal') {
      t.mock.timers.tick(stage === 'headers' ? 19999 : 4999);
      await turn();
      assert.equal(outcome, undefined);
      t.mock.timers.tick(1);
    }
    await turn();
    assert.equal(outcome?.name, stage === 'refusal' ? 'AssertionError' : 'TimeoutError');
    await attempt;
    assert.equal(request.mock.callCount(), 1);
    assert.ok(request.mock.calls[0].arguments[1].signal.aborted);
    assert.equal(cancelled, stage !== 'headers');
  }
  assert.equal(log.mock.calls.filter(call => call.arguments.at(-1) === 'timeout').length, 2);
});

test('A07 refuses late preflight completions even before an overdue timer runs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-late-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected follow-up'); });
  for (const stage of ['headers', 'last byte']) {
    request.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => {
      if (stage === 'headers') { clock += 20000; return new Response('missing', { status: 404 }); }
      clock += 15000;
      return new Response(new ReadableStream({
        pull(stream) {
          clock += 5000;
          stream.enqueue(Buffer.from('missing'));
          stream.close();
        },
      }), { status: 404 });
    });
    await assert.rejects(permission(mkdtempSync(join(root, 'case-')), { live: true }), { name: 'TimeoutError' });
    assert.equal(request.mock.callCount(), 1);
  }
});

test('A07 checks elapsed time on saved preflight responses without a network fallback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-saved-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request'); });
  const dir = join(root, 'practice-policy');
  mkdirSync(dir);
  writeFileSync(join(dir, 'catalog-rules'), 'missing');
  const started = new Date(0).toISOString();
  for (const ms of [-1, 0, 19999, 20000, 20001, 30000]) {
    const entries = Array.from({ length: 8 }, () => ({ status: 404, started, finished: new Date(ms).toISOString() }));
    const replay = permission(root, { saved: { entries } });
    // Only an admissible first response should reach the absent second file.
    if (ms < 0 || ms > 20000) await assert.rejects(replay, assert.AssertionError);
    else await assert.rejects(replay, { code: 'ENOENT', path: join(dir, 'catalog') });
  }
  assert.equal(request.mock.callCount(), 0);
});

test('A07 rechecks live policy files and time before sending a follow-up', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-followup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1700000000000 });
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected follow-up'); });
  for (const reason of ['replaced', 'expired', 'clock rollback', 'control']) {
    const dir = mkdtempSync(join(root, 'attempt-'));
    request.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => new Response('missing', { status: 404 }));
    request.mock.mockImplementationOnce(async () => new Response('refused', { status: 403 }), 1);
    const attempt = assert.rejects(permission(dir, { live: true }), assert.AssertionError);
    await turn();
    const file = join(dir, 'practice-policy', 'catalog-rules');
    if (reason === 'replaced') {
      renameSync(file, file + '.old');
      writeFileSync(file, 'missing');
    }
    t.mock.timers.tick(reason === 'expired' ? 1800000 : 3100);
    if (reason === 'clock rollback') t.mock.timers.setTime(Date.now() - 1000);
    await attempt;
    assert.equal(request.mock.callCount(), reason === 'control' ? 2 : 1, reason);
  }
});

test('A07 policy requires both advertised exercises and the product endpoint', () => {
  const home = '<h1>Scraping demo pages</h1><a href="/javascript-rendering">A</a><a href="/antibot-challenge">B</a>';
  checkExercises(home);
  for (const html of [home.replace('Scraping', ''), home.replace('demo pages', ''), '<base href="https://example.org">' + home,
    home.replace('/javascript-rendering', '/'), home.replace('/antibot-challenge', '/other'),
    home.replace('<a href="/antibot', '<svg><a href="/antibot')]) assert.throws(() => checkExercises(html));
  const policy = 'User-agent: *\nAllow: /\n';
  assert.equal(checkRules(policy), 2200);
  assert.equal(checkRules(policy + 'Crawl-delay: 4\nCrawl-delay: 1'), 4000);
  for (const value of ['', '<html>', ...['Crawl-delay: 11', 'Disallow: /javascript-rendering',
    'Disallow: /ajax/products/json', 'Disallow: /antibot-challenge'].map(v => policy + v)])
    assert.throws(() => checkRules(value));
  for (const spec of plan) {
    const { source } = legacyConfiguration(spec, 2400);
    assert.equal(source.respect_robots_txt, true);
    assert.deepEqual(source.allowed_hosts, ['www.scrapingcourse.com']);
    assert.deepEqual(source.resource_hosts, []);
    assert.deepEqual(source.read_only_post_endpoints, []);
    assert.equal(source.limits.max_total_attempts, 1);
    assert.equal(source.limits.min_interval_ms, 2400);
  }
});

test('A07 checks target content separately from the title or status', () => {
  assert.equal(content('static', ['scraping']).matched, false);
  assert.equal(content('dynamic', Array(12).fill('product')).matched, false);
  assert.equal(content('antibot', ['You have successfully bypassed the Antibot Challenge!']).matched, true);
  for (const value of ['verify', 'Not bypassed the antibot challenge', 'Bypassed the Antibot Challenge?'])
    assert.equal(content('antibot', [value]).matched, false);
});

test('A07 compares ordered controls, repeats and refusal stops without accepting transport errors', () => {
  const rows = plan.map((item, i) => ({ ...item, backend: modes[item.mode], run_id: String(i),
    code: null, http: 200, version: 'test', duration_ms: 1, valid_content: true }));
  assert.equal(evaluateSamples(rows).acceptance, 'PASS');
  assert.equal(evaluateSamples(rows.slice(0, 8)).a07, 'BLOCKED');
  for (const change of [
    a => a.push(a[0]), a => a.reverse(), a => a[3].run_id = a[2].run_id,
    a => a[4].backend = 'chromium', a => a[3].http = 429, a => a[1].code = 'AUTH_REQUIRED',
  ]) {
    const copy = structuredClone(rows);
    change(copy);
    assert.throws(() => evaluateSamples(copy));
  }
  for (const row of rows.slice(3, 8)) { row.valid_content = false; row.code = 'BLOCKED'; }
  const partial = evaluateSamples(rows);
  assert.equal(partial.a07, 'PASS');
  assert.equal(partial.acceptance, 'FAIL');
  assert.equal(partial.aggregate.at(-1).valid, 1);
  assert.equal(partial.aggregate.at(-1).blocked, 2);
  rows.at(-1).valid_content = false;
  assert.equal(evaluateSamples(rows).a07, 'FAIL');
  rows.at(-1).http = null;
  assert.equal(evaluateSamples(rows).a07, 'BLOCKED');
});

test('A07 keeps the rate-limit pause without inventing a page response or resuming', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rate-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/status/429'] };
  const events = [];
  for await (const event of collect(request, { data_dir: dir, source: source({
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, max_attempts_per_request: 1, max_total_attempts: 1 },
  }) })) events.push(event);
  const saved = join(dir, 'runs', events[0].run_id);
  compareJournal(saved, JSON.parse(readFileSync(join(saved, 'config.json'))), events, []);
  const row = checkRateLimit(events, []);
  assert.equal(row.valid_content, false);
  assert.equal(row.http, null);
  assert.ok(stop(row));
  assert.throws(() => checkRateLimit(events, [{}]));
  for (const change of [e => e[2].data.error.code = 'BLOCKED', e => e[3].data.not_before = null,
    e => e[3].data.counts.records++, e => e[3].data.counts.pending_pages--]) {
    const copy = structuredClone(events);
    change(copy);
    assert.throws(() => checkRateLimit(copy, []));
  }
});

test('A07 checks every journal event and record against the same SQLite snapshot', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
  const events = [];
  for await (const event of collect(request, { data_dir: dir, source: source() })) events.push(event);
  const folder = join(dir, 'runs', events[0].run_id);
  const config = JSON.parse(readFileSync(join(folder, 'config.json')));
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.equal(records.length, 1);
  const check = () => compareJournal(folder, config, events, records);
  check();
  const original = events[1].timestamp;
  events[1].timestamp = new Date(Date.parse(original) + 1).toISOString();
  assert.throws(check);
  events[1].timestamp = original;
  assert.throws(() => compareJournal(folder, config, events.slice(1), records));
  assert.throws(() => compareJournal(folder, config, events, []));
  assert.throws(() => compareJournal(folder, config, events, [{ ...records[0], payload: {} }]));
  assert.throws(() => compareJournal(folder, { ...config, binding: null }, events, records));
  check();
});

// Mutate a single SQLite projection, leaving all exported files and events
// unchanged. Each case starts from an independent copy of a completed write.
async function savedJob(t, path, outcome, interval = 0) {
  const data_dir = mkdtempSync(join(tmpdir(), 'practice-job-'));
  t.after(() => rmSync(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
  const events = await Array.fromAsync(collect(request, { data_dir, source: source({
    limits: { min_interval_ms: interval, http_timeout_ms: 5000, max_attempts_per_request: 1, max_total_attempts: 1 },
  }) }));
  const dir = join(data_dir, 'runs', events[0].run_id);
  const config = JSON.parse(readFileSync(join(dir, 'config.json')));
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.equal(events.at(-1).data.lifecycle_state === 'paused' ? 'paused' : events.at(-2).data.page_status, outcome);
  const file = join(dir, 'run.sqlite'), original = readFileSync(file);
  const check = () => compareJournal(dir, config, events, records);
  check();
  return { file, original, config, events, records, check };
}

async function journalCase(t, path, outcome, interval = 0) {
  const { file, original, check } = await savedJob(t, path, outcome, interval);
  return sql => {
    const db = new DatabaseSync(file);
    try { assert.equal(db.prepare(sql).run().changes, 1); }
    finally { db.close(); }
    assert.throws(check, undefined, sql);
    writeFileSync(file, original);
    check();
  };
}

test('A07 compares the complete SQLite attempt with the corresponding event', async t => {
  const reject = await journalCase(t, '/ok', 'success');
  for (const change of ["'$.data.duration_ms',999999", "'$.seq',4", "'$.data.browser_version','unexpected'",
    "'$.timestamp','2000-01-01T00:00:00.000Z'"])
    reject('UPDATE jobs SET last_attempt=json_set(last_attempt,' + change + ')');
  reject("UPDATE jobs SET last_attempt='{\"seq\":4,' || substr(last_attempt,2)");
  reject("UPDATE jobs SET last_attempt=NULL");
});

test('A07 binds the single SQLite task and delivered records to the current run', async t => {
  const reject = await journalCase(t, '/ok', 'success');
  for (const sql of ["DELETE FROM meta WHERE key='run_id'", "UPDATE meta SET value=json_quote('other') WHERE key='run_id'",
    'UPDATE jobs SET position=1', 'UPDATE jobs SET depth=1', "UPDATE jobs SET pagination_chain='[]'",
    'UPDATE jobs SET reported=0', 'UPDATE jobs SET attempts=2', 'UPDATE records SET id=2',
    "INSERT INTO jobs(id,url,position,pagination_chain) VALUES ('other','other',1,'[]')",
    "UPDATE jobs SET result=json_set(result,'$.http_status',201)", 'UPDATE jobs SET result=NULL']) reject(sql);
});

test('A07 checks the seed origin pacing mark and robots delay in the same SQLite snapshot', async t => {
  const reject = await journalCase(t, '/ok', 'success', 100);
  const pace = " WHERE key GLOB 'pace:*'";
  reject('DELETE FROM meta' + pace);
  reject("UPDATE meta SET key='pace:https://other.invalid'" + pace);
  for (const value of ['null', '0', '0.5', '"3000"', '253402300799999'])
    reject("UPDATE meta SET value='" + value + "'" + pace);
  for (const value of ['-1', '1.5', '10001', '"3000"'])
    reject("INSERT OR REPLACE INTO meta SELECT 'crawl_delay:' || substr(key,6), '" + value + "' FROM meta" + pace);
});

test('A07 rejects unrelated pacing entries and delays without a corresponding origin', async t => {
  const reject = await journalCase(t, '/ok', 'success');
  for (const key of ['pace:https://other.invalid', 'pace:http://127.0.0.1:1', 'crawl_delay:http://127.0.0.1:1'])
    reject("INSERT INTO meta VALUES ('" + key + "','1')");
  reject("INSERT INTO meta SELECT key || '/',value FROM meta WHERE key GLOB 'pace:*'");
});

// Project a loopback job onto exact millisecond boundaries. Keep the task
// and events in sync so only the evidence for the request count can fail.
async function browserPacing(t) {
  const { file, config, events, records, check } = await savedJob(t, '/ok', 'success');
  const origin = new URL(config.request.seed_urls[0]).origin;
  const other = origin.replace(/^http:/, 'https:').replace(/:\d+$/, ':1');
  const start = Date.parse(events[1].timestamp);
  config.source.mode = 'browser';
  Object.assign(config.source.limits, { min_interval_ms: 3000, max_browser_requests: 6 });
  const [, first, attempt, record, page, end] = events;
  for (const e of [first, attempt, page]) e.data.backend = 'chromium';
  attempt.timestamp = new Date(start + 20000).toISOString();
  return ({ count = 5, mark = 12000, duration = 12000, elapsed = 12000, delay = 0, second, secondDelay = 0,
    third, thirdDelay = 0, thirdHttp = false, fourth, limit = 6,
    collected = Math.max(mark, second ?? 0, third ?? 0, fourth ?? 0) } = {}) => {
    config.source.limits.max_browser_requests = limit;
    record.data.collected_at = records[0].collected_at = new Date(start + collected).toISOString();
    attempt.data.duration_ms = duration;
    end.data.elapsed_ms = elapsed;
    end.data.counts.network_requests = count;
    const db = new DatabaseSync(file);
    try {
      const put = (key, value) => db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, JSON.stringify(value));
      put('config', config);
      put('lifecycle', end.data);
      put('network_requests', count);
      put('elapsed_ms', elapsed);
      db.exec("DELETE FROM meta WHERE key GLOB 'pace:*' OR key GLOB 'crawl_delay:*'");
      put('pace:' + origin, start + mark);
      if (delay) put('crawl_delay:' + origin, delay);
      if (second !== undefined) put('pace:' + other, start + second);
      if (secondDelay) put('crawl_delay:' + other, secondDelay);
      const extra = (thirdHttp ? origin : other).replace(/:\d+$/, ':2');
      if (third !== undefined) put('pace:' + extra, start + third);
      if (thirdDelay) put('crawl_delay:' + extra, thirdDelay);
      if (fourth !== undefined) put('pace:' + other.replace(/:\d+$/, ':3'), start + fourth);
      db.prepare('UPDATE jobs SET backend=?,last_attempt=?,result=?').run('chromium', JSON.stringify(attempt), JSON.stringify(page.data));
      for (const e of events) db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(e), e.seq);
      db.prepare('UPDATE records SET json=?').run(JSON.stringify(records[0]));
    } finally { db.close(); }
    check();
  };
}

test('A07 requires enough intervals for all requests on one origin across all three clocks', async t => {
  const check = await browserPacing(t);
  check({ duration: 11999 });
  for (const change of [{ mark: 11999 }, { duration: 11998 }, { elapsed: 11999 }, { delay: 3001 }])
    assert.throws(() => check(change));
  check({ count: 3, mark: 20000, duration: 19999, elapsed: 20000, delay: 10000 });
  assert.throws(() => check({ count: 3, mark: 19999, duration: 20000, elapsed: 20000, delay: 10000 }));
  check();
});

test('A07 counts origins separately without pooling spare milliseconds or inventing robots requests', async t => {
  const check = await browserPacing(t);
  check({ mark: 6000, second: 7000, secondDelay: 4000 });
  assert.throws(() => check({ mark: 8999, second: 6999, secondDelay: 4000 }));
  assert.throws(() => check({ second: 4000, secondDelay: 10001 }));
  assert.throws(() => check({ count: 2, second: 3000 }));
  assert.throws(() => check({ second: 20001 }));
  check({ count: 8, second: 12000 });
  assert.throws(() => check({ count: 9, second: 12000 }));
  check();
});

test('A07 reserves time from the last request to collection on both clocks', async t => {
  const check = await browserPacing(t);
  const exact = { mark: 12000, collected: 16000, duration: 15999, elapsed: 16000 };
  check(exact);
  assert.throws(() => check({ ...exact, duration: 15998 }));
  assert.throws(() => check({ ...exact, elapsed: 15999 }));
  check({ ...exact, mark: 12001, duration: 15998 });
});

test('A07 places all origins inside the same attempt even for a robots-only mark', async t => {
  const check = await browserPacing(t);
  const exact = { mark: 7000, second: 8000, secondDelay: 4000, collected: 11000, duration: 9999, elapsed: 11000 };
  check(exact);
  assert.throws(() => check({ ...exact, second: 7999 }));
  assert.throws(() => check({ ...exact, mark: 6999 }));
  check({ ...exact, count: 4, second: 4000 });
  assert.throws(() => check({ ...exact, count: 4, second: 3999 }));
});

test('A07 starts secondary origin waits only after the seed navigation', async t => {
  const check = await browserPacing(t);
  const exact = { count: 4, mark: 4500, second: 8500, secondDelay: 4000 };
  check(exact);
  assert.throws(() => check({ ...exact, second: 8499 }));
  check({ count: 4, delay: 5000, mark: 10000, second: 5000 });
  assert.throws(() => check({ count: 4, delay: 5000, mark: 10000, second: 4999 }));
});

test('A07 distinguishes the only seed request from a later same-origin resource', async t => {
  const check = await browserPacing(t);
  check({ count: 3, mark: 6000, second: 6000 });
  assert.throws(() => check({ count: 3, mark: 6000, second: 5999 }));
  check({ count: 4, mark: 6000, second: 3000 });
  assert.throws(() => check({ count: 4, mark: 5999, second: 3000 }));
});

test('A07 counts the browser slot used by a pending HTTPS robots check', async t => {
  const check = await browserPacing(t);
  const pending = { mark: 18000, second: 3000, duration: 18000, elapsed: 18000 };
  check({ ...pending, count: 7 });
  assert.throws(() => check({ ...pending, count: 8 }));
  check({ ...pending, count: 8, second: 6000 });
});

test('A07 distinguishes an absent cold crawl delay from a stored zero', async t => {
  const reject = await journalCase(t, '/ok', 'success');
  reject("INSERT OR REPLACE INTO meta SELECT 'crawl_delay:' || substr(key,6), '0' FROM meta WHERE key GLOB 'pace:*'");
});

test('A07 serializes the first robots waits of distinct HTTPS origins', async t => {
  const check = await browserPacing(t);
  const exact = { count: 6, mark: 3000, second: 6000, third: 9000 };
  check(exact);
  check({ ...exact, second: 9000, third: 6000 });
  assert.throws(() => check({ ...exact, third: 8999 }));
  assert.throws(() => check({ ...exact, third: 6000 }));
  check({ ...exact, third: 6000, thirdHttp: true });
});

test('A07 respects each HTTPS delay without depending on SQLite insertion order', async t => {
  const check = await browserPacing(t);
  const exact = { count: 6, mark: 3000, second: 12000, secondDelay: 5000, third: 7000, thirdDelay: 4000 };
  check(exact);
  assert.throws(() => check({ ...exact, second: 11999 }));
  const reversed = { ...exact, second: 7000, secondDelay: 4000, third: 12000, thirdDelay: 5000 };
  check(reversed);
  assert.throws(() => check({ ...reversed, third: 11999 }));
});

test('A07 reserves later same-origin gaps when counting serial HTTPS starts', async t => {
  const check = await browserPacing(t);
  const tied = { count: 7, mark: 3000, second: 9000, third: 9000 };
  check(tied);
  assert.throws(() => check({ ...tied, count: 8 }));
  check({ ...tied, count: 8, third: 12000 });
});

test('A07 excludes HTTPS marks strictly inside another first robots wait', async t => {
  const check = await browserPacing(t);
  const exact = { count: 5, mark: 3000, second: 6000, third: 6000 };
  check(exact);
  assert.throws(() => check({ ...exact, third: 5999 }));
  check({ ...exact, third: 5999, thirdHttp: true });
  check({ ...exact, third: 6001 });
});

test('A07 spends an extra browser admission when two HTTPS targets share a last mark', async t => {
  const check = await browserPacing(t);
  const tied = { count: 6, limit: 3, mark: 3000, second: 9000, third: 9000 };
  assert.throws(() => check(tied));
  check({ ...tied, count: 5 }); // One target and one robots check at the same instant.
  check({ ...tied, limit: 4 }); // Two targets on one origin and a pending check on the other.
  check({ ...tied, third: 12000 });
});

test('A07 counts an intervening HTTPS mark against the single-target browser budget', async t => {
  const check = await browserPacing(t);
  const exact = { count: 6, limit: 3, mark: 3000, second: 8000, third: 12000, thirdDelay: 4000 };
  check(exact);
  assert.throws(() => check({ ...exact, third: 11999 }));
  assert.throws(() => check({ ...exact, second: 11999, secondDelay: 4000, third: 8000, thirdDelay: 0 }));
  check({ ...exact, third: 11999, limit: 4 });
});

test('A07 cannot reuse one extra admission for multiple coincident HTTPS targets', async t => {
  const check = await browserPacing(t);
  const tied = { count: 9, limit: 5, mark: 3000, second: 12000, third: 12000, fourth: 12000 };
  assert.throws(() => check(tied));
  check({ ...tied, limit: 6 });
  check({ ...tied, second: 6000 });
});

test('A07 moves a first HTTPS deadline back across fragmented waiting time', async t => {
  const check = await browserPacing(t);
  const split = { count: 8, mark: 3000, second: 6000, third: 8000, fourth: 10000 };
  assert.throws(() => check(split));
  assert.throws(() => check({ ...split, second: 10000, fourth: 6000 }));
  check({ ...split, third: 9000, fourth: 12000 });
});

test('A07 distinguishes a failed SQLite page from a pending rate limit', async t => {
  const failed = await journalCase(t, '/status/404', 'failed');
  failed("UPDATE jobs SET result=json_set(result,'$.http_status',200)");
  failed("UPDATE jobs SET status='success'");
  const paused = await journalCase(t, '/status/429', 'paused');
  paused("UPDATE jobs SET result='null'");
  paused("UPDATE jobs SET status='failed'");
  paused("UPDATE jobs SET last_attempt=json_set(last_attempt,'$.data.not_before',NULL)");
});

test('A07 offline replay never performs live access on malformed evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const block = join(dir, 'block.mjs'), report = join(dir, 'report.json');
  writeFileSync(block, 'globalThis.fetch = () => process.exit(88);');
  writeFileSync(report, 'null');
  const child = spawnSync(process.execPath, ['--import', block, 'scripts/verify-real-sources.mjs',
    '--report', report, '--browser-manifest', report, '--data-dir', dir, '--check-sha256',
    '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b'], { timeout: 30000, encoding: 'utf8' });
  assert.equal(child.status, 2);
  assert.doesNotMatch(child.stderr, /AssertionError|ENOENT|https?:/);
});

test('A07 pins the identified client and single-attempt scope for every public exercise', () => {
  const urls = {
    static: 'https://quotes.toscrape.com/',
    dynamic: 'https://quotes.toscrape.com/js/',
    antibot: 'https://www.scrapethissite.com/pages/advanced/?gotcha=headers',
  };
  for (const spec of plan) {
    const { source, request } = configuration(spec, 4000);
    const url = urls[spec.kind];
    assert.deepEqual(request.seed_urls, [url]);
    assert.deepEqual(source.allowed_hosts, [new URL(url).hostname]);
    assert.deepEqual(source.resource_hosts, []);
    assert.deepEqual(source.read_only_post_endpoints, []);
    assert.equal(source.respect_robots_txt, true);
    assert.equal(source.identify_collector, true);
    assert.equal(source.mode, spec.mode);
    assert.deepEqual(source.browser.omit_assets, ['external', 'images']);
    assert.equal(source.limits.max_total_attempts, 1);
    assert.equal(source.limits.max_redirects, 0);
    assert.equal(source.limits.challenge_wait_ms, 0);
    assert.equal(source.limits.min_interval_ms, 4000);
  }
});

test('A07 rejects missing exercise rules, excessive delays and unexpected control responses', () => {
  const rules = (key, status, body) => verifyResponse(key, status, 'text/plain', Buffer.from(body));
  const agent = 'User-agent: *\n';
  assert.equal(rules('quote-rules', 404, ''), 3000);
  assert.equal(rules('catalog-rules', 410, ''), 3000);
  assert.equal(rules('exercise-rules', 200, agent + 'Crawl-delay: 5\nCrawl-delay: 1'), 5000);
  for (const status of [401, 403, 404, 410, 429, 500])
    assert.throws(() => rules('exercise-rules', status, agent));
  for (const [key, directive] of [['quote-rules', 'Disallow: /js/'], ['quote-rules', 'Disallow: /static/'],
    ['catalog-rules', 'Disallow: /'], ['exercise-rules', 'Disallow: /pages/advanced/?gotcha=headers'],
    ['exercise-rules', 'Crawl-delay: 11']]) assert.throws(() => rules(key, 200, agent + directive));
  for (const status of [200, 400, 403, 429])
    assert.throws(() => verifyResponse('negative', status, 'text/html', Buffer.from('unexpected error')));
  assert.throws(() => verifyResponse('quote-rules', 200, 'text/html', Buffer.from(agent)));
  assert.throws(() => verifyResponse('quote-rules', 404, 'text/plain', Buffer.alloc(524289)));
});

test('A07 requires advertised paths, an unrendered control and ordered content', () => {
  const catalog = '<h1>Web scraping sandbox</h1><a href="http://quotes.toscrape.com/">Default</a>' +
    '<a href="http://quotes.toscrape.com/js">JavaScript</a>';
  const exercise = '<a href="/pages/advanced/?gotcha=headers">Spoofing headers</a>';
  const page = (key, html) => verifyResponse(key, 200, 'text/html', Buffer.from(html));
  page('catalog', catalog);
  page('advanced', exercise);
  for (const bad of [catalog.replace('JavaScript', 'Other'), catalog.replace('/js"', '/"'),
    '<base href="/">' + catalog, '<input type=password>' + catalog]) assert.throws(() => page('catalog', bad));
  assert.throws(() => page('advanced', '<template>' + exercise + '</template>'));
  assert.throws(() => page('advanced', exercise.replace('headers"', 'other"')));
  assert.throws(() => page('unrendered', '<script>var data = [];</script>'));
  assert.throws(() => page('unrendered', '<div class="quote"><b class="author">X</b></div>'));
  assert.equal(targets.static.digest, targets.dynamic.digest);
  assert.equal(targets.dynamic.count, 10);
  const ordered = values => orderedContent('static', values).contentSha256;
  assert.equal(ordered(['a  b', ' c ']), ordered(['a b', 'c']));
  assert.notEqual(ordered(['a', 'b']), ordered(['b', 'a']));
  assert.notEqual(ordered(['a', 'b']), ordered(['a', 'b', 'b']));
  assert.equal(orderedContent('antibot', ['Success']).matched, false);
});

test('A07 rejects inconsistent content flags and incomplete browser comparisons', () => {
  const rows = plan.map((item, i) => ({ ...item, backend: modes[item.mode], run_id: String(i),
    code: null, http: 200, version: 'test', duration_ms: 1, valid_content: true, partial: false }));
  for (const patch of [{ partial: true }, { code: 'CONTENT_INVALID' }, { valid_content: 'yes' },
    { version: null }, { http: 403 }]) {
    const copy = structuredClone(rows);
    for (const row of copy.filter(r => r.kind === 'antibot' && r.mode === 'stealth')) Object.assign(row, patch);
    const check = () => evaluateSamples(copy);
    if (patch.http) assert.throws(check);
    else {
      assert.notEqual(check().acceptance, 'PASS');
      assert.notEqual(check().a07, 'PASS');
    }
  }
});

test('A07 rejects empty agent groups and disguised challenges before another request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-response-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected follow-up'); });
  for (const [status, body] of [
    [200, 'User-agent: \nDisallow: /'], [200, 'User-agent: # missing\nDisallow: /'],
    [200, 'User-agent: *\nAllow: /\nUser-agent:\nDisallow: /'],
    [404, '<title>Just a moment...</title>'], [410, '<form><input type="password"></form>'],
  ]) {
    request.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => new Response(body, { status }));
    await assert.rejects(permission(mkdtempSync(join(root, 'case-')), { live: true }), assert.AssertionError);
    assert.equal(request.mock.callCount(), 1);
  }
  assert.equal(verifyResponse('quote-rules', 404, 'text/plain', Buffer.from('Not found')), 3000);
});

test('A07 preserves missing robots headers on replay and refuses ambiguous media types', async t => {
  const bytes = Buffer.from('Not found');
  for (const status of [404, 410]) for (const type of [undefined, 'text/html']) {
    const key = 'quote-rules', url = 'https://quotes.toscrape.com/robots.txt';
    const row = policyEntry(key, url, { started: 'start', finished: 'end', status, type }, bytes);
    const saved = JSON.parse(JSON.stringify(row));
    assert.deepEqual(row, saved);
    assert.deepEqual(policyEntry(key, url, saved, bytes), saved);
    assert.equal(verifyResponse(key, status, type, bytes), 3000);
  }
  const root = mkdtempSync(join(tmpdir(), 'practice-types-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected follow-up'); });
  for (const value of ['text/plain; charset=UTF-8, text/html', 'text/plain; option="incomplete']) {
    const response = new Response('User-agent: *', { headers: { 'content-type': value } });
    request.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => response);
    await assert.rejects(permission(mkdtempSync(join(root, 'case-')), { live: true }), /Ambiguous preflight/);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(response.bodyUsed, true);
  }
});

test('A07 distinguishes missing robots media types from empty or malformed headers', async t => {
  const bytes = Buffer.from('missing');
  const root = mkdtempSync(join(tmpdir(), 'practice-media-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected follow-up'); });
  for (const status of [404, 410]) {
    for (const key of ['catalog-rules', 'quote-rules']) {
      for (const type of [undefined, 'text/html', 'application/problem+json'])
        assert.equal(verifyResponse(key, status, type, bytes), 3000);
    }
    for (const type of ['', '  ', 'text', 'text/', '/plain', 'text /plain', 'a/b/c', '*/*', 'text/*']) {
      request.mock.resetCalls();
      request.mock.mockImplementationOnce(async () => new Response(bytes, { status, headers: { 'content-type': type } }));
      await assert.rejects(permission(mkdtempSync(join(root, 'case-')), { live: true }), /Ambiguous preflight/);
      assert.equal(request.mock.callCount(), 1);
      for (const key of ['catalog-rules', 'quote-rules'])
        assert.throws(() => verifyResponse(key, status, type, bytes));
    }
  }
});

test('A07 requires an individual exercise heading instead of concatenated or unrelated text', () => {
  const link = '<a href="/pages/advanced/">Advanced topics</a>';
  const page = title => verifyResponse('exercises', 200, 'text/html', Buffer.from(title + link));
  page('<h1> Web Scraping Sandbox </h1>');
  for (const title of ['<h1>Web Scraping </h1><h1>Sandbox</h1>', '<h1>Not a web scraping sandbox</h1>',
    '<template><h1>Web Scraping Sandbox</h1></template>']) assert.throws(() => page(title));
});

test('A07 reads one top-level data array without executing inline JavaScript', () => {
  const data = 'var data = [{"author":{"name":"fixture ];"}}];';
  const authors = (code, attr = '') => unrenderedAuthors(load('<script ' + attr + '>' + code + '</script>'));
  assert.deepEqual(authors('/* prefix */ ' + data + ' throw Error("do not execute");'), ['fixture ];']);
  assert.deepEqual(authors(data, 'type="text/javascript"'), ['fixture ];']);
  for (const code of ['//' + data, '/*' + data + '*/', '`' + data + '`', 'if (false) {' + data + '}',
    'function unused() {' + data + '}', data + data, data + 'var data = [];', data + 'var = ;',
    'var data = makeData();', 'var data = [{"author":{},"author":{"name":"fixture"}}];'])
    assert.throws(() => authors(code));
  for (const attr of ['nomodule', 'language="vbscript"', 'src="unused.js"', 'type="text/plain"'])
    assert.throws(() => authors(data, attr));
});

test('A07 checks the entire declaring script with the correct JavaScript grammar without running it', () => {
  const data = 'var data = [{"author":{"name":"fixture"}}];';
  const authors = (code, type) => unrenderedAuthors(load('<script type="' + type + '">' + code + '</script>'));
  for (const type of ['', 'text/javascript', 'module']) {
    assert.deepEqual(authors(data + 'throw Error("never execute");', type), ['fixture']);
    for (const code of ['declare ' + data, data.replace('data =', 'data: any[] ='), 'return; ' + data,
      'break; ' + data, 'const x = 1; var x; ' + data, data + 'continue;'])
      assert.throws(() => authors(code, type));
  }
  for (const code of ['export ' + data, 'import "unresolved-fixture";' + data, data + 'void import.meta.url;']) {
    assert.throws(() => authors(code, 'text/javascript'));
    assert.deepEqual(authors(code, ' MoDuLe '), ['fixture']);
  }
  assert.throws(() => authors(data, '&nbsp;module'));
  assert.throws(() => authors(data, 'application/javascript&nbsp;'));
  assert.throws(() => authors(data + 'with ({}) {}', 'module'));
});

test('A07 stops collection on a refusal even with HTTP 200 and keeps its comparison outcome', () => {
  for (const code of ['BLOCKED', 'HUMAN_REQUIRED', 'AUTH_REQUIRED', 'RATE_LIMITED', 'NETWORK_ERROR']) {
    const row = { ...plan[0], backend: 'impit', run_id: 'fixture', code, http: 200,
      duration_ms: 1, valid_content: false, partial: false };
    assert.ok(stop(row));
    const result = evaluateSamples([row]);
    assert.equal(result.acceptance, 'BLOCKED');
    assert.equal(result.a07, 'BLOCKED');
    assert.equal(result.aggregate[0].valid, 0);
    assert.equal(result.aggregate.reduce((n, s) => n + s.not_run, 0), 8);
  }
  for (const code of [null, 'CONTENT_INVALID']) assert.equal(stop({ http: 200, code }), false);
});

async function timedCase(t) {
  const data_dir = mkdtempSync(join(tmpdir(), 'practice-times-'));
  t.after(() => rmSync(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  // Use only a loopback run to supply real event shapes. The fixture
  // payload must never count as a successful exercise.
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture',
    seed_urls: [site.base + '/ok'] }, { source: source(), data_dir }));
  assert.equal(events.length, 6);
  const spec = plan[0], config = { ...configuration(spec, 3000), source_adapter: null };
  const { source_id, source_version } = config.source;
  const url = config.request.seed_urls[0], config_hash = hash(config);
  const versions = events[0].data.versions, http = 'fixture';
  const binding = hash({ adapter: 's54.2', versions, browser_lock: http });
  const time = ms => new Date(1700000000000 + ms).toISOString();
  events.forEach((event, i) => { event.timestamp = time([0, 5, 3025, 3029, 3030, 3032][i]); });
  Object.assign(events[0].data, { source_id, source_version, config_hash });
  for (const index of [1, 2, 4]) events[index].data.request_id = hash([source_id, 'GET', url]);
  events[2].data.duration_ms = 3020;
  const payload = { text: 'fixture' };
  Object.assign(events[3].data, { source_id, url, collected_at: time(3025), payload, content_hash: hash(payload),
    record_key: hash([source_id, 'url-position', url, 0]) });
  Object.assign(events[4].data, { url, final_url: url });
  Object.assign(events[5].data, { elapsed_ms: 3028, finished_at: time(3031) });
  assert.equal(events[5].data.counts.network_requests, 2);
  const check = rows => inspectSample(spec, 3000, { versions, http },
    { ...config, config_hash, binding }, rows, rows.filter(e => e.type === 'record_committed').map(e => e.data));
  return { check, events, time };
}

test('A07 binds practice records and attempt timing to the configured run', async t => {
  const { check, events, time } = await timedCase(t);
  assert.equal(check(events).valid_content, false);
  for (const mutate of [
    e => e[0].data.adapter_version = 's52', e => e[0].data.source_version = 'other',
    e => e[2].data.duration_ms = 3022, e => e[2].timestamp = time(3025).replace('Z', '0Z'),
    e => e[2].data.not_before = time(3035), e => e[5].data.not_before = time(3035),
    e => e[3].data.source_record_id = 'unexpected', e => e[3].data.collected_at = time(4),
    e => e[3].data.collected_at = time(3026), e => e[5].data.finished_at = time(3033),
    e => e[5].data.elapsed_ms = 3023, e => e[5].data.elapsed_ms = 3034,
    e => e[5].data.counts.network_requests = 1, e => e[5].data.counts.network_requests = 3,
  ]) {
    const copy = structuredClone(events);
    mutate(copy);
    assert.throws(() => check(copy), assert.AssertionError, String(mutate));
  }
  events[3].data.collected_at = time(3005);
  events[2].data.duration_ms = 3021;
  assert.equal(check(events).valid_content, false);
});

test('A07 allows attempt rounding without shortening the mandatory robots gap', async t => {
  const { check, events, time } = await timedCase(t);
  events[2].data.duration_ms = 2999;
  events[2].timestamp = events[3].data.collected_at = time(3005);
  assert.equal(check(events).valid_content, false);
  events[2].data.duration_ms--;
  assert.throws(() => check(events));
  events[2].data.duration_ms++;
  events[2].timestamp = events[3].data.collected_at = time(3004);
  assert.throws(() => check(events));
});

test('A07 stops the run clock before the finished event is delivered', async t => {
  const { check, events, time } = await timedCase(t);
  const end = events.at(-1);
  end.timestamp = time(5000);
  end.data.elapsed_ms = 3032;
  assert.equal(check(events).valid_content, false);
  end.data.elapsed_ms++;
  assert.throws(() => check(events));
});

async function twoRecordCase(t) {
  const { check, events, time } = await timedCase(t);
  const first = events[3].data;
  const second = structuredClone(events[3]);
  second.data.record_key = hash([first.source_id, 'url-position', first.url, 1]);
  events.splice(4, 0, second);
  events.forEach((e, i) => { e.seq = i + 1; });
  events[5].data.record_count = events[6].data.counts.records = 2;
  events[6].data.seq = events.length;
  return { check, events, time, first, second: second.data };
}

test('A07 rejects early and out-of-order collection times while allowing simultaneous records', async t => {
  const { check, events, time, first, second } = await twoRecordCase(t);
  first.collected_at = time(3004);
  assert.throws(() => check(events));
  first.collected_at = second.collected_at = time(3006);
  assert.equal(check(events).valid_content, false);
  second.collected_at = time(3005);
  assert.throws(() => check(events));
});

test('A07 fits the robots gap and the entire collection span into one attempt', async t => {
  const { check, events, time, first, second } = await twoRecordCase(t);
  first.collected_at = time(3005);
  events[2].data.duration_ms = 3019;
  assert.equal(check(events).valid_content, false);
  events[2].data.duration_ms--;
  assert.throws(() => check(events));
  second.collected_at = time(3024);
  assert.equal(check(events).valid_content, false);
});

test('A07 rechecks earlier evidence and refuses special files without waiting', t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'report'), old = join(root, 'old'), files = new PracticeFiles();
  writeFileSync(file, 'same');
  assert.deepEqual(files.read(file, 4), Buffer.from('same'));
  files.recheck();
  renameSync(file, old);
  writeFileSync(file, 'same');
  assert.throws(() => files.recheck());
  assert.throws(() => files.read(file));
  assert.throws(() => new PracticeFiles().read(file, 3));
  assert.throws(() => new PracticeFiles().read(root));
  if (process.platform !== 'win32') {
    const link = join(root, 'link'), fifo = join(root, 'pipe');
    symlinkSync(file, link);
    assert.throws(() => new PracticeFiles().read(link));
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    const child = spawnSync(process.execPath, ['scripts/verify-real-sources.mjs', '--data-dir', root,
      '--browser-manifest', file, '--report', fifo, '--check-sha256', '0'.repeat(64)],
    { timeout: 10000, encoding: 'utf8' });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /failed at setup/);
    assert.equal(child.stdout, '');
    assert.ok(!child.stderr.includes(root));
  }
});

test('A07 signing requires private offline replay, both explicit paths and an unused destination', t => {
  const dir = mkdtempSync(join(tmpdir(), 'practice-issue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'key'), issued = join(dir, 'issued'), used = join(dir, 'used');
  writeFileSync(used, 'preserve');
  const offline = ['--check-sha256', '1'.repeat(64)], signing = ['--signing-key', key, '--public-receipt', issued];
  for (const [ci, flags] of [
    ['', ['--live', ...signing]], ['', [...offline, '--signing-key', key]],
    ['', [...offline, '--public-receipt', issued]], ['', [...offline, '--signing-key', key, '--public-receipt', used]],
    ['true', [...offline, ...signing]], ['', [...offline, ...signing, ...signing]],
  ]) {
    const child = spawnSync(process.execPath, ['scripts/verify-real-sources.mjs', '--report', used,
      '--data-dir', dir, '--browser-manifest', used, ...flags],
    { env: { ...process.env, CI: ci, GITHUB_ACTIONS: ci }, timeout: 30000, encoding: 'utf8' });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /failed at setup/);
    assert.equal(child.stdout, '');
    assert.ok(!child.stderr.includes(dir));
  }
  assert.equal(readFileSync(used, 'utf8'), 'preserve');
  assert.throws(() => readFileSync(issued), { code: 'ENOENT' });
});

test('A07 requires exactly one explicit live or offline mode and rejects duplicate options', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'practice-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const invalid of [{}, { live: 'false', saved: { entries: [] } }, { live: true, saved: {} }])
    await assert.rejects(permission(dir, invalid), assert.AssertionError);
  const block = join(dir, 'block.mjs');
  writeFileSync(block, 'globalThis.fetch = () => process.exit(88);');
  const check = ['--check-sha256', '1'.repeat(64)];
  for (const flags of [[], ['--live', ...check], ['--live', '--live'], [...check, ...check]]) {
    const child = spawnSync(process.execPath, ['--import', block, 'scripts/verify-real-sources.mjs',
      '--report', join(dir, 'new.json'), '--browser-manifest', block, '--data-dir', join(dir, 'data'), ...flags],
    { timeout: 30000, encoding: 'utf8' });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /failed at setup/);
    assert.doesNotMatch(child.stderr, /AssertionError|ENOENT|https?:/);
  }
});
