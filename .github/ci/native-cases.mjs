import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual, promisify } from 'node:util';
import { fixture, source } from '../../tests/fixture.mjs';
import { checkDelivery } from '../../scripts/cli-delivery.mjs';
import { nativeRun } from './windows-consumer.mjs';
import { checkFixtureRequests } from '../../scripts/browser-acceptance.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { expectedNativeEnding, nativeRunTimeoutMs, nativeTimeoutMs, nativeTiming, recoveryIntervalMs, slowResponseMs } from './native-report.mjs';

const exec = promisify(execFile);
const lines = events => Buffer.from(events.map(event => JSON.stringify(event) + '\n').join(''));
const data = (events, type) => events.filter(e => e.type === type).map(e => e.data);

function ending({ status, lifecycle_state, coverage, stop_reason, resumable }) {
  return { status, lifecycle_state, coverage, stop_reason, resumable };
}

// Only keep deltas. The fixture records both phases in the same process,
// even when the first collector was killed and the second is an SDK call.
function recoveryIntervals(phases) {
  let previous = 0;
  return phases.map(hits => {
    for (const { time } of hits) {
      assert.ok(Number.isFinite(time) && time >= previous, 'Invalid native fixture time');
      previous = time;
    }
    return Math.floor(hits[1].time - hits[0].time);
  });
}

// A fresh runtime loads its own policy. Keep the actual pause/kill boundary:
// observing both pages before resume must not count as a successful recovery.
export function checkNativeTraffic({ base, mode, operation, events, paths, phases }) {
  const backend = { http: 'impit', browser: 'chromium', stealth: 'camoufox' }[mode];
  const crash = operation === 'crash', cancel = operation === 'cancel', timeout = operation === 'timeout';
  const count = paths.length;
  assert.equal(count, crash || operation === 'resume' ? 2 : 1);
  assert.equal(phases.length, count);
  const starts = data(events, 'attempt_started'), results = data(events, 'attempt_result');
  const pages = data(events, 'page_result'), records = data(events, 'record_committed');
  assert.equal(starts.length, count + Number(crash));
  assert.equal(results.length, count);
  assert.equal(pages.length, cancel ? 0 : count);
  assert.equal(records.length, cancel || timeout ? 0 : count);
  assert.equal(events[0].data.source_id, 'fixture');
  const { counts, errors } = events.at(-1).data;
  const network = counts.network_requests;
  assert.deepEqual(errors, timeout ? { TIMEOUT: 1 } : {});
  assert.deepEqual(counts, { requested_pages: count, unique_pages: count, succeeded_pages: records.length,
    failed_pages: Number(timeout), pending_pages: Number(cancel), records: records.length,
    attempts: starts.length, network_requests: network });
  const observed = phases.reduce((sum, hits) => sum + hits.length, 0);
  // A browser can reserve budget for an icon then close before dispatch.
  assert.ok(Number.isSafeInteger(network) && (mode === 'http' ? network === observed : network >= observed));
  const pauses = data(events, 'run_paused'), resumes = data(events, 'run_resumed');
  assert.equal(pauses.length, Number(operation === 'resume'));
  assert.equal(resumes.length, count - 1);
  if (pauses.length) {
    assert.equal(pauses[0].elapsed_ms, resumes[0].elapsed_ms);
    const paused = pauses[0].counts.network_requests;
    assert.ok(paused >= phases[0].length && network - paused >= phases[1].length);
  }
  for (const [i, path] of paths.entries()) {
    const hits = phases[i];
    checkFixtureRequests(base, hits, [path]);
    assert.equal(hits[1]?.url, path);
    if (mode === 'http') assert.equal(hits.length, 2);
    for (const [index, { headers }] of hits.entries()) {
      const expected = 'fixture_session=private-fixture';
      // Policy requests are anonymous. An icon may be requested before or
      // after the browser processes Set-Cookie on the session fixture.
      const restore = operation === 'session-restore';
      const icon = index > 1 && (restore || operation === 'session-save');
      assert.ok(headers.authorization === undefined && headers['proxy-authorization'] === undefined,
        'Unexpected authorization on fixture request');
      assert.ok(index === 1 && restore ? headers.cookie === expected
        : headers.cookie === undefined || (icon && headers.cookie === expected), 'Unexpected fixture session scope');
    }
    const url = base + path, retry = crash && i === 1;
    const request_id = createHash('sha256').update(JSON.stringify(['fixture', 'GET', url])).digest('hex');
    assert.deepEqual(starts[i], { request_id, backend, attempt_count: 1 });
    if (retry) assert.deepEqual(starts[i + 1], { request_id, backend, attempt_count: 2 });
    for (const row of cancel ? [results[i]] : [results[i], pages[i]]) {
      assert.equal(row.request_id, request_id);
      assert.equal(row.backend, backend);
      assert.equal(row.attempt_count, retry ? 2 : 1);
    }
    if (cancel) continue;
    assert.equal(pages[i].url, url);
    assert.equal(pages[i].record_count, timeout ? 0 : 1);
    if (timeout) continue;
    assert.equal(pages[i].http_status, 200);
    assert.equal(pages[i].final_url, url);
    assert.equal(records[i].source_id, 'fixture');
    assert.equal(records[i].url, url);
  }
  const outcome = ending(events.at(-1).data);
  if (pauses.length) outcome.pause = ending(pauses[0]);
  if (timeout || cancel) {
    assert.deepEqual(paths, ['/slow']);
    const { error } = results[0];
    assert.ok(error && error.backend === backend && error.attempt_count === 1);
    const { code, stage, retryable, retry_after_ms } = error;
    outcome.failure = { code, stage, retryable, retry_after_ms };
    if (timeout) {
      // The fixture has not sent headers yet. In particular, a local proxy
      // challenge cannot supply the target's status or final URL.
      const [page] = pages;
      assert.ok(isDeepStrictEqual(error, page.error), 'Inconsistent slow page error');
      assert.equal(page.validation, 'not_run');
      assert.ok(page.http_status === null && page.final_url === null, 'Unexpected slow page response');
    }
  }
  assert.ok(isDeepStrictEqual(outcome, expectedNativeEnding(mode, operation)), 'Unexpected native fixture ending');
  // In the crash case the second attempt started after a budget reservation.
  // The stored charge at resume can include unused time. Count only the
  // completed first attempt against it, never the interrupted attempt.
  const [firstGap, lastGap] = resumes.length ? recoveryIntervals(phases) : [];
  const timing = nativeTiming(mode, operation, {
    duration_ms: results.at(-1).duration_ms, elapsed_ms: events.at(-1).data.elapsed_ms,
    robots_to_page_ms: lastGap,
    before_resume: resumes.length ? { duration_ms: results[0].duration_ms, elapsed_ms: resumes[0].elapsed_ms,
      robots_to_page_ms: firstGap } : undefined,
  });
  return { ...outcome, ...timing };
}

// Return only the binding. Never include a private storage snapshot or a
// cookie diff in the native receipt or the CI failure message.
export function checkNativeSession(bytes, backend, base) {
  try {
    const snapshot = decodeJson(bytes, 'native session', false);
    const { schema_version, binding, state } = snapshot;
    assert.deepEqual(Object.keys(snapshot).sort(), ['binding', 'schema_version', 'state']);
    assert.equal(schema_version, '1');
    assert.match(binding, /^[a-f0-9]{64}$/);
    const expected = { value: 'private-fixture', domain: new URL(base).hostname, path: '/', httpOnly: true };
    if (backend === 'impit') {
      assert.deepEqual(Object.keys(state), ['cookies']);
      const { cookies } = state.cookies;
      assert.ok(Array.isArray(cookies) && cookies.length === 1);
      // tough-cookie omits default flags and stamps the two access times.
      const { creation, lastAccessed, ...cookie } = cookies[0];
      for (const stamp of [creation, lastAccessed]) {
        assert.equal(new Date(stamp).toISOString(), stamp);
      }
      assert.deepEqual(cookie, { ...expected, key: 'fixture_session', sameSite: 'lax', hostOnly: true });
    } else {
      assert.ok(backend === 'chromium' || backend === 'camoufox');
      assert.deepEqual(Object.keys(state).sort(), backend === 'chromium'
        ? ['browser_state'] : ['browser_state', 'config', 'prefs']);
      assert.deepEqual(state.browser_state, {
        cookies: [{ ...expected, name: 'fixture_session', sameSite: 'Lax', secure: false, expires: -1 }],
        origins: [{ origin: base, localStorage: [{ name: 'fixture_state', value: 'saved' }] }],
      });
      if (backend === 'camoufox') {
        for (const obj of [state.config, state.prefs])
          assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length > 0);
        for (const pref of Object.values(state.prefs))
          assert.ok(typeof pref === 'string' || typeof pref === 'boolean' || Number.isFinite(pref));
      }
    }
    return binding;
  } catch {
    throw new Error('Invalid native fixture session');
  }
}

// Retain only fixed fixture paths, lifecycle and results, never raw headers.
function observation(events, phases) {
  const last = events.at(-1).data;
  assert.ok(!JSON.stringify(events).includes('private-fixture'));
  return {
    types: events.map(e => e.type),
    attempts: data(events, 'attempt_result').map(a => [a.backend, a.browser_version, a.outcome, a.error?.code ?? null]),
    pages: data(events, 'page_result').map(p => [p.backend, p.page_status, p.error?.code ?? null]),
    requests: phases.map(hits => hits[1].url),
    records: last.counts.records,
  };
}


// Windows terminates a process on ChildProcess.kill(). Exercise real crash
// recovery independently of the cooperative AbortSignal pause above.
async function interrupted(sdk, cli, root, args, options, markResume) {
  const { data_dir } = options;
  const task = exec(process.execPath, [cli, 'collect', ...args], {
    cwd: root, timeout: 60000, killSignal: 'SIGKILL', encoding: 'buffer',
  });
  const done = task.then(() => null, error => error);
  const reader = createInterface({ input: task.child.stdout });
  let id, attempts = 0, resumeAfter = 0;
  try {
    for await (const line of reader) {
      const event = JSON.parse(line);
      resumeAfter++;
      if (event.type !== 'attempt_started' || ++attempts !== 2) continue;
      id = event.run_id;
      await assert.rejects(exec(process.execPath, [cli, 'resume', '--run-id', id, '--data-dir', data_dir],
        { cwd: root, timeout: 15000 }), failure => {
        const { error } = JSON.parse(failure.stdout);
        return failure.code === 4 && error.code === 'RESUME_INCOMPATIBLE' && error.stage === 'lock';
      });
      assert.equal(task.child.kill('SIGKILL'), true);
      break;
    }
  } finally {
    reader.close();
    if (!task.child.killed && task.child.exitCode === null) task.child.kill('SIGKILL');
    await done;
  }
  const failure = await done;
  assert.ok(id && failure?.killed && Buffer.isBuffer(failure.stdout));
  markResume();
  const suffix = await Array.fromAsync(sdk.resume(id, options));
  assert.equal(suffix[0]?.run_id, id);
  const events = await checkDelivery(Buffer.concat([failure.stdout, lines(suffix)]),
    data_dir, sdk, { interrupted: true, resumeAfter });
  assert.deepEqual(events.slice(resumeAfter), suffix);
  assert.deepEqual(data(events, 'record_committed').map(r => r.payload.title), ['测试项目 Café', '测试项目 Café']);
  return events;
}

export async function exercise(installed, root, browser_manifest, python, onRun) {
  const sdk = await import(pathToFileURL(join(installed, 'dist/index.js')).href);
  const cli = join(installed, 'dist/cli/index.js');
  const data_dir = join(root, '采集 data');
  const options = { data_dir, browser_manifest };
  // browser_timeout_ms includes the cold launch and guard binding. Hold
  // the reply well beyond it and require an actual in-flight GET on every
  // backend. A startup timeout alone must never certify page cancellation.
  const site = await fixture({ slowResponseMs });
  const rows = [];
  const child = { cwd: root, timeout: 90000, encoding: 'buffer', killSignal: 'SIGKILL' };
  try {
    const request = paths => ({ schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) });
    let start = 0, split;
    const markResume = () => { split = site.hits.length; };
    function save(mode, operation, events, paths) {
      const phases = split === undefined ? [site.hits.slice(start)]
        : [site.hits.slice(start, split), site.hits.slice(split)];
      const checked = checkNativeTraffic({ base: site.base, mode, operation, events, paths, phases });
      const row = { mode, operation, ...observation(events, phases), ...checked };
      start = site.hits.length;
      split = undefined;
      rows.push(row);
      onRun?.(nativeRun(row, events));
      console.error(JSON.stringify(row));
    }
    const limits = { min_interval_ms: 0, run_timeout_ms: nativeRunTimeoutMs, max_attempts_per_request: 1 };
    const config = source({ schema_version: '4', limits });
    const sourcePath = join(root, 'source.json'), requestPath = join(root, 'request.json');
    await writeFile(sourcePath, JSON.stringify(config));
    await writeFile(requestPath, JSON.stringify(request(['/ok'])));
    const args = ['--data-dir', data_dir, '--source', sourcePath, '--request', requestPath];
    const cliRun = await exec(process.execPath, [cli, 'collect', ...args], child);
    const received = await checkDelivery(cliRun.stdout, data_dir, sdk);
    assert.equal(data(received, 'record_committed')[0].payload.title, '测试项目 Café');
    save('http', 'cli', received, ['/ok']);
    const py = await exec(python, [join(installed, 'examples/python-consumer.py'), '--cli', cli, ...args], child);
    const summary = decodeJson(py.stderr, 'Python summary', false);
    const record = decodeJson(py.stdout, 'Python record', false);
    const saved = await readFile(join(data_dir, 'runs', summary.run_id, 'events.jsonl'));
    const verified = await checkDelivery(saved, data_dir, sdk);
    assert.deepEqual(summary, verified.at(-1).data);
    assert.deepEqual([record], data(verified, 'record_committed'));
    assert.equal(record.payload.title, '测试项目 Café');
    save('http', 'python', verified, ['/ok']);

    await writeFile(sourcePath, JSON.stringify({ ...config, limits: { ...limits,
      min_interval_ms: recoveryIntervalMs.crash, max_attempts_per_request: 2 } }));
    const pair = ['/ok?a', '/ok?b'];
    await writeFile(requestPath, JSON.stringify(request(pair)));
    save('http', 'crash', await interrupted(sdk, cli, root, args, options, markResume), pair);

    const bindings = new Set();
    for (const mode of ['http', 'browser', 'stealth']) {
      const http = mode === 'http';
      const paths = http ? pair : ['/dynamic?a', '/dynamic?b'];
      const title = http ? '测试项目 Café' : 'Rendered by JavaScript';
      const input = { ...config, mode, ...(!http && { browser: { wait_selector: 'h1' } }) };
      const pause = new AbortController();
      const events = [];
      for await (const e of sdk.collect(request(paths), {
        ...options, source: { ...input, limits: { ...limits, min_interval_ms: recoveryIntervalMs.resume } }, pause_signal: pause.signal,
      })) {
        events.push(e);
        if (e.type === 'record_committed') pause.abort();
      }
      await checkDelivery(lines(events), data_dir, sdk, { paused: true });
      const paused = events.at(-1).data;
      assert.equal(paused.counts.pending_pages, 1);
      assert.equal(paused.counts.records, 1);
      const resumeAfter = events.length;
      markResume();
      for await (const e of sdk.resume(paused.run_id, options)) events.push(e);
      await checkDelivery(lines(events), data_dir, sdk, { resumeAfter });
      assert.deepEqual(data(events, 'record_committed').map(r => r.payload.title), [title, title]);
      save(mode, 'resume', events, paths);

      // Abort only after the server observed the in-flight page, not at preflight.
      const cancel = new AbortController();
      const timer = setInterval(() => {
        if (site.hits.slice(start).some(h => h.url === '/slow')) cancel.abort();
      }, 10);
      try {
        const cancelled = await Array.fromAsync(sdk.collect(request(['/slow']),
          { ...options, source: input, signal: cancel.signal }));
        assert.ok(cancel.signal.aborted);
        await checkDelivery(lines(cancelled), data_dir, sdk);
        save(mode, 'cancel', cancelled, ['/slow']);
      } finally { clearInterval(timer); }

      const timed = await Array.fromAsync(sdk.collect(request(['/slow']), { ...options, source: {
        ...input, limits: { ...limits, [http ? 'http_timeout_ms' : 'browser_timeout_ms']: nativeTimeoutMs(mode) },
      } }));
      await checkDelivery(lines(timed), data_dir, sdk);
      save(mode, 'timeout', timed, ['/slow']);

      const backend = http ? 'impit' : mode === 'browser' ? 'chromium' : 'camoufox';
      let savedBinding;
      for (const [url, expected] of [['/set-session', 'Saved'], http
        ? ['/read-http-session', 'cookie:yes'] : ['/read-session', 'cookie:yes/storage:saved']]) {
        const session = await Array.fromAsync(sdk.collect(request([url]), {
          ...options, source: { ...input, session_ref: 'native' },
        }));
        await checkDelivery(lines(session), data_dir, sdk);
        const saving = expected === 'Saved';
        save(mode, saving ? 'session-save' : 'session-restore', session, [url]);
        for (const attempt of data(session, 'attempt_result')) {
          if (attempt.error) {
            const { stage, code, message } = attempt.error;
            const markers = ['configuration', 'launch', 'frame storage', 'session state', 'private browser',
              'page', 'dispatch', 'context', 'navigation', 'guard', 'content', 'response', 'storage'];
            console.error('Session failure', mode, stage, code, attempt.duration_ms,
              markers.filter(key => message.toLowerCase().includes(key)));
          }
        }
        assert.equal(data(session, 'record_committed')[0]?.payload.title, expected);
        const bytes = await readFile(join(data_dir, 'sessions', 'fixture', backend, 'native', 'state.json'));
        const binding = checkNativeSession(bytes, backend, site.base);
        if (saving) {
          assert.ok(!bindings.has(binding), 'Shared session binding across backends');
          bindings.add(binding);
          savedBinding = binding;
        } else assert.ok(binding === savedBinding, 'Session binding changed on restore');
      }
    }
    return rows;
  } finally { await site.close(); }
}

if (import.meta.main) {
  const [installed, root, path] = process.argv.slice(2);
  let sqlite;
  const require = createRequire(join(root, 'package.json'));
  const DB = require('better-sqlite3');
  const db = new DB(':memory:');
  try { sqlite = db.prepare('SELECT sqlite_version() AS v').get().v; } finally { db.close(); }
  require('impit-win32-x64-msvc');
  require('@crawlee/fs-storage-native-win32-x64-msvc');
  // These references travel only through the private pipe to the parent.
  const history = [];
  const rows = await exercise(installed, root, path, 'python', run => history.push(run));
  console.log(JSON.stringify({ rows, sqlite, history }));
}
