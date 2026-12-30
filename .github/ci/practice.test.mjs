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
import { compareJournal, checkRateLimit, evaluateSamples, inspectSample, replaySample, stop } from '../../scripts/practice-evidence.mjs';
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
async function browserPacing(t, { httpsSeed = false } = {}) {
  const { file, config, events, records, check } = await savedJob(t, '/ok', 'success');
  const [, first, attempt, record, page, end] = events;
  const url = httpsSeed ? config.request.seed_urls[0].replace(/^http:/, 'https:') : config.request.seed_urls[0];
  if (httpsSeed) {
    config.request.seed_urls[0] = url;
    const id = hash([config.source.source_id, 'GET', url]);
    for (const e of [first, attempt, page]) e.data.request_id = id;
    page.data.url = page.data.final_url = url;
    for (const row of [record.data, records[0]]) {
      row.url = url;
      row.record_key = hash([config.source.source_id, 'url-position', url, 0]);
    }
  }
  const origin = new URL(url).origin;
  const other = origin.replace(/^http:/, 'https:').replace(/:\d+$/, ':1');
  const start = Date.parse(events[1].timestamp);
  config.source.mode = 'browser';
  Object.assign(config.source.limits, { min_interval_ms: 3000, max_browser_requests: 6 });
  for (const e of [first, attempt, page]) e.data.backend = 'chromium';
  return ({ count = 5, mark = 12000, duration = 12000, elapsed = 12000, delay = 0, second, secondDelay = 0,
    third, thirdDelay = 0, thirdHttp = false, fourth, more = [], moreDelays = [], limit = 6,
    collected = Math.max(mark, second ?? 0, third ?? 0, fourth ?? 0, ...more) } = {}) => {
    config.source.limits.max_browser_requests = limit;
    attempt.timestamp = new Date(start + Math.max(20000, duration)).toISOString();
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
      const extra = (thirdHttp ? origin.replace(/^https:/, 'http:') : other).replace(/:\d+$/, ':2');
      if (third !== undefined) put('pace:' + extra, start + third);
      if (thirdDelay) put('crawl_delay:' + extra, thirdDelay);
      if (fourth !== undefined) put('pace:' + other.replace(/:\d+$/, ':3'), start + fourth);
      for (const [i, offset] of more.entries()) {
        const url = other.replace(/:\d+$/, ':' + (4 + i));
        put('pace:' + url, start + offset);
        if (moreDelays[i]) put('crawl_delay:' + url, moreDelays[i]);
      }
      db.prepare('UPDATE jobs SET id=?,url=?,pagination_chain=?,backend=?,last_attempt=?,result=?').run(
        first.data.request_id, url, JSON.stringify([first.data.request_id]), 'chromium', JSON.stringify(attempt), JSON.stringify(page.data));
      for (const e of events) db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(e), e.seq);
      db.prepare('UPDATE records SET record_key=?,json=?').run(records[0].record_key, JSON.stringify(records[0]));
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

test('A07 reserves the repeated seed admission before counting tied HTTPS targets', async t => {
  const check = await browserPacing(t);
  const tied = { count: 7, limit: 4, mark: 9000, second: 9000, third: 9000 };
  // Navigating before 9 s requires a second seed request. Two first
  // HTTPS waits cannot both end at 9 s on the two remaining admissions.
  assert.throws(() => check(tied));
  check({ ...tied, mark: 3000 });
  check({ ...tied, limit: 5 });
  check({ ...tied, third: 12000 });
});

test('A07 fits different HTTPS request counts into one shared first-wait schedule', async t => {
  const check = await browserPacing(t);
  const shared = { count: 8, limit: 45, mark: 3000, second: 6000, third: 12000 };
  // Four secondary targets would require one on A and three on B.
  // Both would need the entire 3–6 s interval for their first wait.
  assert.throws(() => check(shared));
  assert.throws(() => check({ ...shared, second: 12000, third: 6000 }));
  check({ ...shared, count: 7 });
  check({ ...shared, second: 9000 });
  check({ ...shared, third: 15000, duration: 15000, elapsed: 15000 });
});

test('A07 cannot reuse an uninterrupted HTTPS window across two first waits', async t => {
  const check = await browserPacing(t);
  const split = { count: 7, limit: 45, mark: 3000, second: 5000, third: 11000, fourth: 11000 };
  check(split);
  assert.throws(() => check({ ...split, third: 10999, fourth: 10999 }));
  assert.throws(() => check({ ...split, second: 5001 }));
  check({ ...split, count: 6, second: 5001 });
});

test('A07 accounts for the HTTP proxy admission before its independent robots wait', async t => {
  const check = await browserPacing(t);
  const mixed = { mark: 3000, second: 12000, third: 5999, thirdHttp: true, limit: 4 };
  // The HTTP target was already counted, even if its proxy is still waiting.
  check({ ...mixed, count: 7 });
  assert.throws(() => check({ ...mixed, count: 4 }));
  check({ ...mixed, count: 5 });
});

test('A07 includes the first counted HTTP target even with no completed proxy interval', async t => {
  const check = await browserPacing(t);
  const proxy = { mark: 3000, third: 5999, thirdHttp: true, limit: 2 };
  check({ ...proxy, count: 4 });
  check({ ...proxy, third: 3000, count: 4 });
  assert.throws(() => check({ ...proxy, third: 2999, count: 4 }));
  assert.throws(() => check({ ...proxy, count: 3 }));
  assert.throws(() => check({ ...proxy, limit: 3, count: 5 }));
  // A later seed mark can only follow the proxy if the seed was counted twice.
  const earlierProxy = { ...proxy, mark: 9000, limit: 3 };
  assert.throws(() => check({ ...earlierProxy, count: 4 }));
  check({ ...earlierProxy, count: 5 });
  check({ ...earlierProxy, third: 9000, count: 4 });
  const mixed = { ...proxy, second: 6000, limit: 3 };
  check({ ...mixed, count: 6 });
  assert.throws(() => check({ ...mixed, count: 7 }));
  assert.throws(() => check({ ...mixed, second: 5999, count: 6 }));
});

test('A07 preserves full HTTPS schedules across groups and the 45 admission limit', async t => {
  const check = await browserPacing(t);
  const full = { mark: 3000, more: [6000, 9000, 12000, 15000, 18000], duration: 18000, elapsed: 18000 };
  check({ ...full, count: 12, limit: 6 });
  assert.throws(() => check({ ...full, count: 13, limit: 7 }));
  assert.throws(() => check({ ...full, more: full.more.toReversed(), count: 13, limit: 7 }));
  check({ ...full, count: 13, limit: 8 });
  const pending = { mark: 3000, more: Array(44).fill(3000), limit: 45 };
  check({ ...pending, count: 46 });
  assert.throws(() => check({ ...pending, count: 47 }));
});

test('A07 never shares the same first wait between early and late HTTPS origins', async t => {
  const check = await browserPacing(t);
  const trial = { mark: 3000, limit: 45, count: 10 };
  // Only one first wait can finish at 6 s. Serving the fifth origin
  // twice by 9 s would also require its first wait to finish by 6 s.
  for (const more of [[6000, 6000, 6000, 6000, 9000], [9000, 6000, 6000, 6000, 6000]]) {
    assert.throws(() => check({ ...trial, more }));
    check({ ...trial, more, count: 9 });
  }
  const at = last => check({ ...trial, more: [6000, 6000, 6000, 6000, last] });
  at(12000);
  assert.throws(() => at(11999));
});

test('A07 fits the shared HTTPS timeline and pending admissions at the same time', async t => {
  const check = await browserPacing(t);
  const trial = { mark: 3000, more: [6000, 6000, 7000, 12000, 13000], duration: 13000, elapsed: 13000 };
  // A shorter schedule leaves more origins waiting on robots, so it
  // spends an additional admission even at the same target count.
  assert.throws(() => check({ ...trial, count: 11, limit: 7 }));
  check({ ...trial, count: 11, limit: 8 });
  check({ ...trial, count: 10, limit: 7 });
});

test('A07 keeps the same wait bound for many coincident HTTPS marks', async t => {
  const check = await browserPacing(t);
  for (const n of [9, 17, 33, 43, 44]) {
    const trial = { mark: 3000, more: [...Array(n - 1).fill(6000), 9000], limit: 45 };
    check({ ...trial, count: n + 4 });
    assert.throws(() => check({ ...trial, count: n + 5 }));
  }
});

test('A07 resolves crowded HTTPS schedules with unequal delays and fragmented windows', async t => {
  const check = await browserPacing(t);
  // Each pair gives the last mark and minimum delay in seconds. The first
  // two schedules fit, but the third lacks enough uninterrupted intervals.
  function run(limit, count, pairs) {
    const more = pairs.map(([mark]) => mark * 1000);
    const moreDelays = pairs.map(([, gap]) => gap * 1000);
    const duration = Math.max(...more);
    check({ limit, count, mark: 3000, more, moreDelays, duration, elapsed: duration });
  }
  run(35, 53, [
    [6, 6], [12, 3], [21, 6], [30, 7], [33, 10], [36, 3], [39, 3], [42, 6], [54, 4], [54, 10],
    [57, 3], [60, 5], [63, 3], [69, 3], [69, 4], [69, 5], [75, 3], [78, 10], [81, 3], [87, 7],
    [93, 3], [93, 3],
  ]);
  run(45, 60, [
    [4, 3], [6, 9], [7, 6], [17, 3], [17, 6], [23, 3], [28, 3], [41, 3], [44, 5], [48, 5],
    [53, 6], [53, 10], [55, 3], [56, 3], [57, 3], [58, 4], [59, 5], [61, 3], [61, 3], [67, 3],
    [67, 3], [68, 3], [69, 3], [71, 10], [74, 3], [75, 3], [81, 8], [82, 5],
  ]);
  assert.throws(() => run(45, 57, [
    [4, 3], [5, 3], [8, 3], [8, 5], [8, 8], [9, 3], [12, 3], [12, 9], [13, 3], [17, 5],
    [18, 3], [19, 10], [23, 3], [24, 3], [24, 4], [29, 3], [30, 3], [31, 3], [33, 7], [34, 3],
    [34, 10], [35, 3], [37, 8], [38, 5], [43, 3], [46, 3], [48, 3], [51, 3], [55, 3], [55, 6],
    [56, 3], [59, 3], [59, 3], [59, 8], [60, 3], [62, 3], [63, 3],
  ]), /Inconsistent practice request timing or browser budget/);
});

test('A07 excludes intermediate HTTPS seed dispatches from a cold wait but permits both endpoints', async t => {
  const check = await browserPacing(t, { httpsSeed: true });
  const trial = { limit: 4, count: 6, mark: 9000 };
  // The seed needs dispatches at 3, 6 and 9 seconds. The other HTTPS
  // origin cannot hold the gate across 6 s. HTTP proxy pacing is separate.
  for (const second of [6001, 7000, 8999])
    assert.throws(() => check({ ...trial, second }), /Inconsistent practice request timing/);
  check({ ...trial, second: 6000 });
  check({ ...trial, second: 9000 });
  check({ ...trial, second: 7000, count: 5 });
  check({ ...trial, third: 7000, thirdHttp: true });
});

test('A07 can move an intermediate seed dispatch to the end of a longer wait', async t => {
  const check = await browserPacing(t, { httpsSeed: true });
  const trial = { mark: 12000, secondDelay: 4000, limit: 5, count: 7 };
  // A single target at 11 s would mask the seed dispatch at 9 s.
  // Two targets at 7 and 11 s allow the seed to use 3, 7 and 12 s.
  assert.throws(() => check({ ...trial, second: 10999 }), /Inconsistent practice request timing/);
  check({ ...trial, second: 11000 });
  check({ ...trial, second: 10999, count: 6 });
});

test('A07 holds the gate against intermediate dispatches of other HTTPS resources', async t => {
  const check = await browserPacing(t);
  const trial = { mark: 3000, limit: 5, count: 8 };
  // Three targets at 6, 9 and 12 s cannot share 6–10 s with a cold wait.
  for (const pair of [{ second: 10000, secondDelay: 4000, third: 12000 },
    { second: 12000, third: 10000, thirdDelay: 4000 }]) {
    assert.throws(() => check({ ...trial, ...pair }), /Inconsistent practice request timing/);
    check({ ...trial, ...pair, count: 7 });
  }
  check({ ...trial, second: 9000, third: 12000 });
});

test('A07 reconsiders first wait order when a later HTTPS dispatch needs the same interval', async t => {
  const check = await browserPacing(t);
  const trial = { mark: 3000, limit: 6, count: 9, duration: 16000, elapsed: 16000 };
  for (const reverse of [false, true]) {
    const run = last => check({ ...trial, more: reverse ? [16000, last] : [last, 16000],
      moreDelays: reverse ? [3000, 5000] : [5000, 3000] });
    assert.throws(() => run(15999), /Inconsistent practice request timing/);
    run(16000);
  }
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

test('A07 keeps exact decimal crawl delays without shortening fractional milliseconds', () => {
  const rules = 'User-agent: *\nCrawl-delay: ';
  for (const [value, ms] of [['4.001', 4001], ['4.0010000000000001', 4002], ['8.018', 8018],
    ['9.99999999999999999', 10000], ['8.125\nCrawl-delay: 4.001', 8125]]) {
    assert.equal(checkRules(rules + value), ms);
    for (const key of ['catalog-rules', 'quote-rules', 'exercise-rules'])
      assert.equal(verifyResponse(key, 200, 'text/plain', Buffer.from(rules + value)), ms);
  }
  for (const value of ['10.0000000000000001', '11\nCrawl-delay: 4.001']) {
    assert.throws(() => checkRules(rules + value));
    assert.throws(() => verifyResponse('quote-rules', 200, 'text/plain', Buffer.from(rules + value)));
  }
});

test('A07 stops on agent labels the robots parser would normalize to an empty token', () => {
  const rules = text => verifyResponse('exercise-rules', 200, 'text/plain', Buffer.from(text));
  for (const agent of ['123', '/1.0', '?', ':', '\0']) {
    const invalid = 'User-agent: ' + agent + '\rDisallow: /';
    assert.throws(() => rules(invalid));
    assert.throws(() => rules('User-agent: *\nAllow: /\n' + invalid));
  }
  assert.equal(rules('User-agent: OtherBot/2.0\rDisallow: /\rUser-agent: *\rAllow: /'), 3000);
  assert.throws(() => rules('User-agent: WEB-COLLECTOR-CORE/1.0 # version\nDisallow: /'));
});

test('A07 stops on a mixed robots and login or challenge response in live preflight and replay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'practice-mixed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1700000000000 });
  t.mock.method(console, 'error', () => {});
  const request = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
  const rules = 'User-agent: *\nAllow: /\n';
  for (const html of ['<title>Just a moment...</title>', '<form id="challenge-form"></form>',
    '<form action="#login"><input type="password"></form>']) {
    const body = rules + 'Please wait ' + html;
    const dir = mkdtempSync(join(root, 'case-'));
    request.mock.resetCalls();
    request.mock.mockImplementationOnce(async () => new Response(body, { status: 200 }));
    const attempt = assert.rejects(permission(dir, { live: true }), assert.AssertionError);
    await turn();
    t.mock.timers.tick(3100);
    await attempt;
    assert.equal(request.mock.callCount(), 1);
    const started = new Date().toISOString();
    const entries = Array.from({ length: 8 }, () => ({ status: 200, type: 'text/plain', started, finished: started }));
    await assert.rejects(permission(dir, { saved: { entries } }), assert.AssertionError);
    assert.equal(request.mock.callCount(), 1);
  }
  const note = rules + '# Example: <input type="password">\nCrawl-delay: 6';
  assert.equal(verifyResponse('catalog-rules', 200, 'text/plain', Buffer.from(note)), 6000);
});

test('A07 isolates robots comments from login and challenge markup on other lines', () => {
  const rules = extra => verifyResponse('quote-rules', 200, 'text/plain', Buffer.from('User-agent: *\n' + extra));
  for (const end of ['\n', '\r\n', '\r']) {
    assert.equal(rules('Note: a < b' + end + '# Example: <input type=password>'), 3000);
    assert.equal(rules('Allow: / # <title>Just a moment</title>' + end + 'Note: a < b'), 3000);
    assert.throws(() => rules('# <textarea>' + end + 'Login: <input type=password>'));
    assert.throws(() => rules('Allow: / # <title>Info</title>' + end + 'Error: <title>Just a moment</title>'));
    assert.throws(() => rules('Gateway: <form action="#login">' + end + 'Field: <input type=password>'));
  }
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

test('A07 distinguishes script-wide data declarations from property names and local bindings', () => {
  const data = 'var data = [{"author":{"name":"fixture"}}];';
  for (const type of ['text/javascript', 'module']) {
    const script = text => '<script type="' + type + '">' + text + '</script>';
    const authors = html => unrenderedAuthors(load(html));
    for (const extra of [
      'var {data} = {};', 'var {x: {y: data}} = {x:{}};', 'var [,,...data] = [];',
      'var [{a: [data]}] = [{a:[]}];', 'if (true) {var data = [];}',
      'for (var data of []) {}', 'for (var data in {}) {}', 'try {var data;} finally {}',
    ]) {
      for (const html of [script(data + extra), script(extra + data), script(data) + script(extra)])
        assert.throws(() => authors(html), /top-level var data/, extra);
    }
    const local = 'var {data: other} = {}; var [,,name] = []; function f() {var data;} ' +
      'class A { static {var data;} } for (let data of []) {} {const data = [];}';
    assert.deepEqual(authors(script(local + data + 'throw Error("never execute");')), ['fixture']);
  }
});

test('A07 rejects competing top-level function and class names without mistaking inner names for bindings', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const authors = html => unrenderedAuthors(load(html));
  for (const declaration of ['function data() {}', 'async function* data() {}', 'class data {}',
    'function d\\u0061ta() {}', 'class dat\\u0061 {}']) {
    const script = '<script>' + declaration + '</script>';
    for (const html of [script + data, data + script])
      assert.throws(() => authors(html), /top-level var data/, declaration);
  }
  assert.throws(() => authors(data.replace('</script>', 'function data() {}</script>')), /top-level var data/);
  const local = 'const f = function data() {}; const C = class data {}; class A { data() {} } ' +
    'function outer() { class data {} } const obj = {data() {}};';
  assert.deepEqual(authors('<script>' + local + '</script>' + data), ['fixture']);
});

test('A07 distinguishes legacy block functions from strict and local declarations', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const authors = (body, attr = '') => unrenderedAuthors(load(data + '<script ' + attr + '>' + body + '</script>'));
  const block = '{function data() {}}';
  for (const extra of [block, 'if (true) function data() {}', 'label: function data() {}',
    'switch (1) {case 1: function data() {}}', 'try {throw {}} catch (data) {' + block + '}',
    '"use\\x20strict";' + block, '0; "use strict";' + block])
    assert.throws(() => authors(extra), /top-level var data/, extra);
  for (const local of ['"use strict";' + block, '"prefix"; /* comment */ \'use strict\';' + block,
    '{async function data() {}}', '{function* data() {}}', '{class data {}}',
    '{let data;' + block + '}', 'for (const data of [1]) ' + block, '{class data {} ' + block + '}',
    'switch (1) {case 1: let data; ' + block + '}', 'try {throw {}} catch ({data}) {' + block + '}',
    'function outer() ' + block, 'class A {static ' + block + '}'])
    assert.deepEqual(authors(local), ['fixture'], local);
  assert.deepEqual(authors(block, 'type="module"'), ['fixture']);
});

test('A07 checks the local name of module imports and named default declarations', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const authors = code => unrenderedAuthors(load(data + '<script type="module">' + code + '</script>'));
  for (const statement of ['import data from "fixture";', 'import * as data from "fixture";',
    'import {data} from "fixture";', 'import other, {x, value as data} from "fixture";',
    'import {value as d\\u0061ta} from "fixture";', 'export default function data() {}',
    'export default class data {}'])
    assert.throws(() => authors(statement), /top-level var data/, statement);
  for (const statement of ['import "fixture";', 'import {data as other} from "fixture";',
    'export {x as data} from "fixture";', 'export * as data from "fixture";',
    'export default function () {}', 'export default class { data() {} }'])
    assert.deepEqual(authors(statement), ['fixture'], statement);
});

test('A07 ignores template content consistently when looking for scripts or rendered authors', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const inert = '<template><template>' + data + '</template><div class="quote"><b class="author">X</b></div></template>';
  const authors = html => unrenderedAuthors(load(html));
  assert.throws(() => authors('<template>' + data + '</template>'));
  assert.deepEqual(authors(inert + data), ['fixture']);
  assert.deepEqual(authors(data + '<noscript>' + data + '</noscript>'), ['fixture']);
  assert.throws(() => authors(data + '<div class="quote"><b class="author">X</b></div>'));
});

test('A07 rejects a competing data binding at the same step in preflight and offline replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'practice-bindings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = 1700000000000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  t.mock.method(console, 'error', () => {});
  const catalog = '<h1>Web Scraping Sandbox</h1><a href="http://quotes.toscrape.com/">Default</a>' +
    '<a href="http://quotes.toscrape.com/js">JavaScript</a>';
  const body = '<script>var data = [{"author":{"name":"fixture"}}];</script><script>class data {}</script>';
  const request = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected follow-up'));
  for (const [i, text] of ['missing', catalog, 'missing', body].entries())
    request.mock.mockImplementationOnce(async () => new Response(text, i % 2
      ? { headers: { 'content-type': 'text/html' } } : { status: 404 }), i);
  const attempt = assert.rejects(permission(dir, { live: true }), /top-level var data/);
  for (let i = 0; i < 3; i++) { await turn(); t.mock.timers.tick(3100); }
  await attempt;
  assert.equal(request.mock.callCount(), 4);
  assert.equal(readFileSync(join(dir, 'practice-policy', 'unrendered'), 'utf8'), body);
  const entries = Array.from({ length: 8 }, (_, i) => {
    const started = new Date(now + i * 3100).toISOString();
    return { status: i % 2 ? 200 : 404, type: i % 2 ? 'text/html' : 'text/plain', started, finished: started };
  });
  await assert.rejects(permission(dir, { saved: { entries } }), /top-level var data/);
  assert.equal(request.mock.callCount(), 4);
});

test('A07 recognizes classic script aliases for both authors and competing declarations', () => {
  const data = 'var data = [{"author":{"name":"fixture"}}];';
  const authors = html => unrenderedAuthors(load(html));
  const names = ['text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript',
    'application/x-ecmascript', 'application/x-javascript',
    ...Array.from({ length: 6 }, (_, i) => 'text/javascript1.' + i)];
  for (const name of names) {
    const attrs = ['type="\t' + name.toUpperCase() + '\f"'];
    if (name.startsWith('text/')) attrs.push('language="' + name.slice(5) + '"');
    for (const attr of attrs) {
      const script = code => '<script ' + attr + '>' + code + '</script>';
      assert.throws(() => authors('<script>' + data + '</script>' + script('let data;')), /top-level var data/, attr);
      assert.deepEqual(authors(script(data)), ['fixture'], attr);
      assert.throws(() => authors(script('export ' + data)), /Invalid exercise script/, attr);
    }
  }
});

test('A07 respects type precedence and exact language values on inline scripts', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const authors = html => unrenderedAuthors(load(html));
  for (const attr of ['language="javascript "', 'language="ecmascript&#9;"', 'language=" javascript"',
    'type="text/plain" language="javascript"', 'type=" "', 'type="text/javascript1.6"',
    'type="text/javascript; charset=utf-8"', 'type="application/javascript1.5"',
    'type="text/javascript&nbsp;"', 'type="&#x202f;module"', 'type="text/jscript" nomodule']) {
    const script = data.replace('<script>', '<script ' + attr + '>');
    assert.throws(() => authors(script), { code: 'ERR_ASSERTION' }, attr);
    assert.deepEqual(authors(script + data), ['fixture'], attr);
  }
  for (const attr of ['language="vbscript" type=""', 'type="text/javascript" language="vbscript"',
    'language="JaVaScRiPt"', 'language=""'])
    assert.deepEqual(authors(data.replace('<script>', '<script ' + attr + '>')), ['fixture'], attr);
});

test('A07 refuses data under ambiguous script type whitespace even alongside a valid script', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const authors = html => unrenderedAuthors(load(html));
  for (const type of [' MoDuLe ', 'module&#9;', '&#11;text/javascript', 'application/javascript&#x2002;',
    '&#x3000;text/jscript', 'text/javascript&#x1680;', 'text/javascript&#x200a;', 'text/javascript&#x2028;',
    'text/javascript&#x205f;']) {
    const script = data.replace('<script>', '<script type="' + type + '">');
    assert.throws(() => authors(script), /Ambiguous exercise script type/, type);
    assert.throws(() => authors(script + data), /Ambiguous exercise script type/, type);
    assert.deepEqual(authors(script.replace('var data', 'var local') + data), ['fixture'], type);
  }
});

test('A07 blocks competing modules with nomodule even though they cannot supply evidence', () => {
  const data = '<script>var data = [{"author":{"name":"fixture"}}];</script>';
  const authors = html => unrenderedAuthors(load(html));
  for (const attr of ['nomodule type="module"', 'type=" MoDuLe " nomodule="false"']) {
    const script = data.replace('<script>', '<script ' + attr + '>');
    assert.throws(() => authors(data + script), /Ambiguous exercise script type/, attr);
    assert.throws(() => authors(script), /Ambiguous exercise script type/, attr);
    assert.deepEqual(authors(data + script.replace('var data', 'var other')), ['fixture'], attr);
  }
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
    assert.deepEqual(authors(code, 'MoDuLe'), ['fixture']);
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

test('A07 retains policy and run directory identities after reading their files', async t => {
  if (process.platform === 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'practice-parents-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
  const id = '11111111-1111-4111-8111-111111111111';
  const time = new Date(0).toISOString();
  for (const folder of ['practice-policy', 'runs', join('runs', id)]) {
    const data = mkdtempSync(join(root, 'case-')), files = new PracticeFiles();
    // Stop after reading the first file. The same tracker stays in use
    // through the later trials and signing in a completed replay.
    const first = folder === 'practice-policy' ? folder : join('runs', id);
    const dir = join(data, first);
    mkdirSync(dir, { recursive: true });
    if (folder === 'practice-policy') {
      const entries = Array.from({ length: 8 }, () => ({ status: 404, started: time, finished: time }));
      writeFileSync(join(dir, 'catalog-rules'), 'missing');
      await assert.rejects(permission(data, { saved: { entries } }, files), { code: 'ENOENT', path: join(dir, 'catalog') });
    } else {
      writeFileSync(join(dir, 'events.jsonl'), '');
      await assert.rejects(replaySample(data, id, plan[0], 3000, {}, undefined, files),
        { code: 'ENOENT', path: join(dir, 'records.jsonl') });
    }
    files.recheck();
    const path = join(data, folder), original = join(data, 'previous');
    renameSync(path, original);
    symlinkSync(original, path);
    assert.throws(() => files.recheck(), /evidence directory/, folder);
  }
  assert.equal(fetch.mock.callCount(), 0);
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
