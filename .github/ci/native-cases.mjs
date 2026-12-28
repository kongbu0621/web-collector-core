import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fixture, source } from '../../tests/fixture.mjs';
import { checkDelivery } from '../../scripts/cli-delivery.mjs';
import { nativeRun } from './windows-consumer.mjs';

const exec = promisify(execFile);
const lines = events => Buffer.from(events.map(event => JSON.stringify(event) + '\n').join(''));
const data = (events, type) => events.filter(e => e.type === type).map(e => e.data);

// Only controlled loopback requests. Retain the lifecycle and attempt results,
// never cookies, paths, customer records, browser profile or HTTP headers.
function observation(events, hits) {
  const last = events.at(-1).data;
  assert.ok(!JSON.stringify(events).includes('private-fixture'));
  return {
    types: events.map(e => e.type),
    attempts: data(events, 'attempt_result').map(a => [a.backend, a.browser_version, a.outcome, a.error?.code ?? null]),
    pages: data(events, 'page_result').map(p => [p.backend, p.page_status, p.error?.code ?? null]),
    requests: hits.map(h => h.url).filter(url => url !== '/robots.txt' && url !== '/favicon.ico'),
    records: last.counts.records, status: last.status,
  };
}


// Windows terminates a process on ChildProcess.kill(). Exercise real crash
// recovery independently of the cooperative AbortSignal pause above.
async function interrupted(sdk, cli, root, args, options) {
  const { data_dir } = options;
  const task = exec(process.execPath, [cli, 'collect', ...args], {
    cwd: root, timeout: 60000, killSignal: 'SIGKILL',
  });
  const done = task.then(() => null, error => error);
  const reader = createInterface({ input: task.child.stdout });
  let id, attempts = 0;
  try {
    for await (const line of reader) {
      const event = JSON.parse(line);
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
  assert.ok(id && (await done)?.killed);
  const suffix = await Array.fromAsync(sdk.resume(id, options));
  assert.equal(suffix[0].type, 'run_resumed');
  assert.equal(suffix[0].data.previous_state, 'running');
  const output = await readFile(join(data_dir, 'runs', id, 'events.jsonl'), 'utf8');
  const events = output.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.slice(-suffix.length), suffix);
  assert.deepEqual(await sdk.readRun(id, { data_dir }), suffix.at(-1).data);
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
  const site = await fixture({ slowResponseMs: 45000 });
  const rows = [];
  const child = { cwd: root, timeout: 90000, encoding: 'buffer', killSignal: 'SIGKILL' };
  try {
    const request = paths => ({ schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) });
    let start = 0;
    function save(mode, operation, events) {
      const row = { mode, operation, ...observation(events, site.hits.slice(start)) };
      start = site.hits.length;
      rows.push(row);
      onRun?.(nativeRun(row, events));
      console.error(JSON.stringify(row));
    }
    const limits = { min_interval_ms: 0, run_timeout_ms: 120000, max_attempts_per_request: 1 };
    const config = source({ schema_version: '4', limits });
    const sourcePath = join(root, 'source.json'), requestPath = join(root, 'request.json');
    await writeFile(sourcePath, JSON.stringify(config));
    await writeFile(requestPath, JSON.stringify(request(['/ok'])));
    const args = ['--data-dir', data_dir, '--source', sourcePath, '--request', requestPath];
    const cliRun = await exec(process.execPath, [cli, 'collect', ...args], child);
    const received = await checkDelivery(cliRun.stdout, data_dir, sdk);
    assert.equal(data(received, 'record_committed')[0].payload.title, '测试项目 Café');
    save('http', 'cli', received);
    const py = await exec(python, [join(installed, 'examples/python-consumer.py'), '--cli', cli, ...args], child);
    const summary = JSON.parse(py.stderr.toString().trim().split('\n').at(-1));
    const saved = await readFile(join(data_dir, 'runs', summary.run_id, 'events.jsonl'));
    const verified = await checkDelivery(saved, data_dir, sdk);
    assert.deepEqual(summary, verified.at(-1).data);
    assert.deepEqual([JSON.parse(py.stdout)], data(verified, 'record_committed'));
    assert.equal(JSON.parse(py.stdout).payload.title, '测试项目 Café');
    save('http', 'python', verified);

    await writeFile(sourcePath, JSON.stringify({ ...config, limits: { ...limits, min_interval_ms: 8000, max_attempts_per_request: 2 } }));
    await writeFile(requestPath, JSON.stringify(request(['/ok?a', '/ok?b'])));
    save('http', 'crash', await interrupted(sdk, cli, root, args, options));

    for (const mode of ['http', 'browser', 'stealth']) {
      const http = mode === 'http';
      const path = http ? '/ok' : '/dynamic';
      const title = http ? '测试项目 Café' : 'Rendered by JavaScript';
      const input = { ...config, mode, ...(!http && { browser: { wait_selector: 'h1' } }) };
      const pause = new AbortController();
      const events = [];
      for await (const e of sdk.collect(request([path + '?a', path + '?b']), {
        ...options, source: { ...input, limits: { ...limits, min_interval_ms: 1000 } }, pause_signal: pause.signal,
      })) {
        events.push(e);
        if (e.type === 'record_committed') pause.abort();
      }
      await checkDelivery(lines(events), data_dir, sdk, { paused: true });
      const paused = events.at(-1).data;
      assert.equal(paused.counts.pending_pages, 1);
      assert.equal(paused.counts.records, 1);
      const resumeAfter = events.length;
      for await (const e of sdk.resume(paused.run_id, options)) events.push(e);
      await checkDelivery(lines(events), data_dir, sdk, { resumeAfter });
      assert.deepEqual(data(events, 'record_committed').map(r => r.payload.title), [title, title]);
      save(mode, 'resume', events);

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
        save(mode, 'cancel', cancelled);
      } finally { clearInterval(timer); }

      const timed = await Array.fromAsync(sdk.collect(request(['/slow']), { ...options, source: {
        ...input, limits: { ...limits, [http ? 'http_timeout_ms' : 'browser_timeout_ms']: http ? 1800 : 15000 },
      } }));
      await checkDelivery(lines(timed), data_dir, sdk);
      save(mode, 'timeout', timed);
      const [attempt] = data(timed, 'attempt_result');
      assert.deepEqual(rows.at(-1).requests, ['/slow']);
      assert.equal(attempt.error?.code, 'TIMEOUT');
      rows.at(-1).duration_ms = attempt.duration_ms;
      assert.ok(attempt.duration_ms >= (http ? 1800 : 15000) - 1 && attempt.duration_ms < 45000);

      for (const [url, expected] of [['/set-session', 'Saved'], http
        ? ['/read-http-session', 'cookie:yes'] : ['/read-session', 'cookie:yes/storage:saved']]) {
        const session = await Array.fromAsync(sdk.collect(request([url]), {
          ...options, source: { ...input, session_ref: 'native' },
        }));
        await checkDelivery(lines(session), data_dir, sdk);
        const saving = expected === 'Saved';
        save(mode, saving ? 'session-save' : 'session-restore', session);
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
        if (saving && !http) {
          const backend = mode === 'browser' ? 'chromium' : 'camoufox';
          const { state } = JSON.parse(await readFile(join(data_dir, 'sessions', 'fixture', backend, 'native', 'state.json')));
          const { origins, cookies } = state.browser_state;
          assert.ok(cookies.some(c => c.name === 'fixture_session' && c.value === 'private-fixture'));
          assert.ok(origins.some(o => o.origin === site.base && o.localStorage.some(item =>
            item.name === 'fixture_state' && item.value === 'saved')));
          if (mode === 'stealth') assert.ok(state.config && state.prefs);
        }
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
