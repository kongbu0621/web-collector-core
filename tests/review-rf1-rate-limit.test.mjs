import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, executeCleanup, exportRun, planCleanup, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function setup(t, path = '/status/429', limits = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf1-rate-')), site = await fixture();
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, run_timeout_ms: 90000, retry_transient_errors: true, retry_base_ms: 1, ...limits,
  } });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [site.base + path] };
  const start = options => collect(request, { data_dir, source: config, ...options });
  const inspect = id => exportRun(id, { data_dir, format: 'json' });
  async function consume(rows, invalid = false) {
    const file = join(data_dir, 'source.json'), cli = join(data_dir, 'replay.mjs');
    const summary = rows.at(-1).data;
    const code = { success: 0, failed: 4, null: 5, cancelled: 130 }[summary.status];
    await writeFile(file, JSON.stringify(config));
    await writeFile(cli, 'for(const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row));process.exitCode=' + code);
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--data-dir', data_dir, '--cli', cli, '--source', file,
        ...(rows[0].seq > 1 ? ['--run-id', summary.run_id] : [])], { encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, invalid ? 1 : code, result.stderr);
    if (invalid) {
      assert.match(result.stderr, /Invalid cooldown deadline|Unexpected event after rate limit|Inconsistent rate limit|Invalid attempt result/);
      assert.equal(result.stdout, '');
    } else assert.deepEqual(JSON.parse(result.stderr.trim().split('\n').at(-1)), summary);
  }
  return { site, data_dir, start, inspect, consume };
}

// Keep the result mirror, stored clock and both copies of the ending in sync.
async function rejectJournal(env, rows, interrupted = false) {
  const { site, data_dir, inspect } = env;
  const id = rows[0].run_id, file = join(data_dir, 'runs', id, 'run.sqlite');
  const db = new DatabaseSync(file);
  const end = rows.at(-1).data;
  try {
    db.exec('BEGIN');
    for (const row of rows) {
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(row), row.seq);
      if (row.type === 'attempt_started')
        db.prepare('UPDATE jobs SET last_attempt=NULL WHERE id=?').run(row.data.request_id);
      if (row.type === 'attempt_result')
        db.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(JSON.stringify(row), row.data.request_id);
    }
    if (!interrupted) db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(end));
    if (rows.at(-1).type === 'run_finished') db.exec("UPDATE meta SET value='0' WHERE key='paused_at'");
    const until = interrupted ? rows.find(e => e.type === 'attempt_result').data.not_before : end.not_before;
    db.prepare("UPDATE meta SET value=? WHERE key='not_before'").run(String(until ? Date.parse(until) : 0));
    db.exec('COMMIT');
  } finally { db.close(); }
  const bytes = await readFile(file), hits = site.hits.length;
  await assert.rejects(inspect(id), { code: 'STORAGE_ERROR' });
  if (interrupted || end.resumable) {
    const received = [];
    await assert.rejects(async () => {
      for await (const e of resume(id, { data_dir })) received.push(e);
    }, { code: 'STORAGE_ERROR' });
    assert.deepEqual(received, []);
  } else {
    const selection = { data_dir, run_ids: [id], retain_days: 0 };
    assert.equal((await planCleanup(selection)).entries.find(e => e.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
  }
  assert.equal(site.hits.length, hits);
  assert.deepEqual(await readFile(file), bytes);
}

function markLimited(attempt, end) {
  attempt.error.code = 'RATE_LIMITED';
  attempt.not_before = new Date(Date.now() + 60000).toISOString();
  if (end) end.not_before = attempt.not_before;
}

const cases = [
  ['missing 429 deadline', undefined, attempt => { attempt.not_before = null; }],
  ['epoch as 429 deadline', undefined, attempt => { attempt.not_before = new Date(0).toISOString(); }],
  ['caller pause erasing the whole cooldown', undefined, (attempt, end) => {
    attempt.not_before = end.not_before = null;
    end.stop_reason = 'caller_paused';
  }],
  ['summary one millisecond short', undefined, (attempt, end) => {
    end.not_before = new Date(Date.parse(attempt.not_before) - 1).toISOString();
  }],
  ['retry before resume', '/retry-once', markLimited],
  ['failed page before resume', '/status/404', markLimited],
  ['attempt budget ending instead of pause', undefined, (attempt, end, row) => {
    row.type = 'run_finished';
    Object.assign(end, { lifecycle_state: 'failed', status: 'failed', resumable: false,
      stop_reason: 'max_total_attempts', coverage: 'capped', finished_at: row.timestamp });
  }, { max_total_attempts: 1 }],
];

for (const [name, path, change, limits] of cases) {
  for (const target of ['SQLite', 'Python']) test('RF1 ' + target + ' refuses ' + name, async t => {
    const env = await setup(t, path, limits);
    const rows = await Array.fromAsync(env.start());
    const end = rows.at(-1), attempt = rows.find(e => e.type === 'attempt_result').data;
    assert.equal(attempt.outcome, 'failed');
    if (target === 'Python') await env.consume(rows);
    else assert.equal((await env.inspect(end.run_id)).records, end.data.counts.records);
    change(attempt, end.data, end);
    if (target === 'Python') await env.consume(rows, true);
    else await rejectJournal(env, rows);
  });
}

// Stop before the next result or page acknowledgement. There is no terminal
// summary here that could independently expose the impossible transition.
for (const [path, cutBefore, last] of [
  ['/retry-once', 'attempt_result', 'attempt_started'],
  ['/status/404', 'page_result', 'attempt_result'],
]) {
  test('RF1 rejects interrupted work after rate limit before ' + cutBefore, async t => {
    const env = await setup(t, path), rows = [];
    const { appendEvent } = RunStore.prototype;
    const cut = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      if (event.type === cutBefore && (cutBefore === 'page_result' || event.data.attempt_count === 2))
        throw new Error('interrupted');
      return appendEvent.call(this, event, ...args);
    });
    await assert.rejects(async () => {
      for await (const e of env.start()) rows.push(e);
    }, { code: 'STORAGE_ERROR' });
    cut.mock.restore();
    assert.equal(rows.at(-1).type, last);
    assert.equal((await env.inspect(rows[0].run_id)).records, 0);
    markLimited(rows.find(e => e.type === 'attempt_result').data);
    await rejectJournal(env, rows, true);
  });
}

test('RF1 Python permits a longer shared cooldown but refuses an invalid UTC deadline', async t => {
  const env = await setup(t);
  const rows = await Array.fromAsync(env.start());
  const end = rows.at(-1).data;
  end.not_before = new Date(Date.parse(end.not_before) + 1).toISOString();
  await env.consume(rows);
  for (const invalid of ['2026-02-30T00:00:00.000Z', 'later', 1]) {
    end.not_before = invalid;
    await env.consume(rows, true);
  }
});

test('RF1 Python refuses a successful attempt carrying a retry deadline', async t => {
  const env = await setup(t, '/ok');
  const rows = await Array.fromAsync(env.start());
  await env.consume(rows);
  rows.find(e => e.type === 'attempt_result').data.not_before = new Date().toISOString();
  await env.consume(rows, true);
});

for (const max of [1, 2]) test('RF1 expired cooldown resumes with attempt limit ' + max, async t => {
  const env = await setup(t, '/rate-once', { max_attempts_per_request: max });
  const rows = await Array.fromAsync(env.start()), id = rows[0].run_id;
  assert.equal(rows.at(-1).data.stop_reason, 'rate_limited');
  await env.consume(rows);
  const until = Date.parse(rows.at(-1).data.not_before);
  t.mock.method(Date, 'now', () => until);
  const rest = await Array.fromAsync(resume(id, { data_dir: env.data_dir }));
  assert.equal(rest[0].type, 'run_resumed');
  assert.equal(rest.at(-1).data.stop_reason, max === 1 ? 'page_budget' : 'queue_exhausted');
  assert.equal(env.site.hits.length, max);
  assert.equal((await env.inspect(id)).records, max - 1);
  await env.consume(rest);
});

for (const action of ['pause', 'cancel']) test('RF1 caller can still ' + action + ' after 429', async t => {
  const env = await setup(t), rows = [], stop = new AbortController();
  const key = action === 'pause' ? 'pause_signal' : 'signal';
  for await (const e of env.start({ [key]: stop.signal })) {
    rows.push(e);
    if (e.type === 'attempt_result') stop.abort();
  }
  const end = rows.at(-1).data;
  assert.equal(end.stop_reason, action === 'pause' ? 'caller_paused' : 'caller_cancelled');
  assert.equal((await env.inspect(end.run_id)).records, 0);
  await env.consume(rows);
  if (action === 'pause') {
    const early = await Array.fromAsync(resume(end.run_id, { data_dir: env.data_dir }));
    assert.deepEqual(early.map(e => e.type), ['run_paused']);
    assert.equal(early[0].data.not_before, end.not_before);
    await env.consume(early);
  }
  assert.equal(env.site.hits.length, 1);
});
