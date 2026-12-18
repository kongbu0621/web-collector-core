import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectMany, readRun, resume, validateConfig } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const defaults = validateConfig(source({ limits: undefined })).limits;

async function setup(t, paths, limits = {}) {
  const data_dir = await mkdtemp(join(tmpdir(), 's54-consumer-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const job = {
    source: source({ respect_robots_txt: false, limits: { min_interval_ms: 0, ...limits } }),
    request: { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) },
  };
  async function run(cap = 10, pause) {
    const events = [];
    for await (const { event } of collectMany([job], { data_dir, limits: { max_total_attempts: cap },
      pause_signal: pause?.signal })) {
      events.push(event);
      if (event.type === 'attempt_result') pause?.abort();
    }
    const end = events.at(-1).data;
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    return events;
  }
  async function replay(events, mode = 'jobs', cap = 10) {
    const input = join(data_dir, 'input.json'), cli = join(data_dir, 'replay.mjs');
    const batch = mode === 'jobs';
    const rows = batch ? events.map(event => ({ source_id: 'fixture', event })) : events;
    const end = events.at(-1).data;
    const code = { failed: 4, partial: 3, success: 0, cancelled: 130, null: 5 }[end.status];
    await writeFile(input, JSON.stringify(batch ? { jobs: [job], limits: { max_total_attempts: cap } } : job.source));
    await writeFile(cli, 'for(const row of ' + JSON.stringify(rows) + ')console.log(JSON.stringify(row));process.exitCode=' + code);
    const args = mode.startsWith('resume') ? ['--run-id', end.run_id] : [];
    if (mode !== 'resume-id') args.push(batch ? '--jobs' : '--source', input);
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--data-dir', data_dir, '--cli', cli, ...args], { encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    return { status: result.status, error: result.stderr, records: result.stdout.split('\n').filter(Boolean).map(s => JSON.parse(s)) };
  }
  return { job, run, replay, data_dir };
}

for (const key of ['max_total_attempts', 'max_pages']) {
  for (const mode of ['jobs', 'source']) {
    test('S5.4 Python checks ' + key + ' before emitting the next row / ' + mode, async t => {
      const { job, run, replay } = await setup(t, ['/ok?first', '/ok?next']);
      const events = await run(2);
      const valid = await replay(events, mode, 2);
      assert.equal(valid.status, 0, valid.error);
      assert.equal(valid.records.length, 2);
      job.source.limits[key] = 1;
      const bad = await replay(events, mode, 2);
      assert.equal(bad.status, 1);
      assert.deepEqual(bad.records, valid.records.slice(0, 1));
      assert.match(bad.error, /source budget exceeded/);
    });
  }

  test('S5.4 Python distinguishes a real ' + key + ' cap from an omitted one', async t => {
    const { job, run, replay } = await setup(t, ['/ok?a', '/ok?b'], { [key]: 1 });
    const events = await run(1);
    assert.equal(events.at(-1).data.stop_reason, key);
    assert.equal((await replay(events, 'jobs', 1)).status, 3);
    // The batch is out of attempts, but there was no shared budget warning.
    delete job.source.limits[key];
    const bad = await replay(events, 'jobs', 1);
    assert.equal(bad.status, 1);
    assert.match(bad.error, /Inconsistent stop reason/);
  });
}

test('S5.4 Python applies the default retry count when the batch permits more', async t => {
  const n = defaults.max_attempts_per_request + 1;
  const { job, run, replay } = await setup(t, ['/status/503'], {
    max_attempts_per_request: n, retry_transient_errors: true, retry_base_ms: 1,
  });
  const events = await run(n);
  assert.equal(events.at(-1).data.counts.attempts, n);
  assert.equal((await replay(events, 'jobs', n)).status, 4);
  delete job.source.limits.max_attempts_per_request;
  const bad = await replay(events, 'jobs', n);
  assert.equal(bad.status, 1);
  assert.match(bad.error, /Invalid or already completed request/);
});

test('S5.4 Python checks the default source deadline even without a limits object', async t => {
  const { job, run, replay } = await setup(t, ['/ok']);
  const events = await run();
  delete job.source.limits;
  const end = events.at(-1).data;
  end.elapsed_ms = defaults.run_timeout_ms;
  assert.equal((await replay(events)).status, 0);
  end.elapsed_ms++;
  assert.equal((await replay(events)).status, 1);
  job.source.limits = { run_timeout_ms: end.elapsed_ms };
  assert.equal((await replay(events)).status, 0);
});

test('S5.4 Python rejects a failed page without a start on a fresh stream', async t => {
  const { run, replay } = await setup(t, ['/status/404']);
  const events = await run();
  assert.equal((await replay(events)).status, 4);
  const [start, page, end] = events.filter(e => !e.type.startsWith('attempt_'));
  page.seq = 2;
  page.data.attempt_count = page.data.error.attempt_count = 0;
  end.seq = end.data.seq = 3;
  end.data.counts.attempts = end.data.counts.network_requests = 0;
  const bad = await replay([start, page, end]);
  assert.equal(bad.status, 1);
  assert.match(bad.error, /Invalid page result/);
});

test('S5.4 Python includes earlier attempts in a resumed request without counting the retry twice', async t => {
  const { job, run, replay, data_dir } = await setup(t, ['/retry-once'], {
    max_total_attempts: 2, retry_transient_errors: true, retry_base_ms: 500,
  });
  const paused = await run(2, new AbortController());
  assert.equal(paused.at(-1).type, 'run_paused');
  const events = await Array.fromAsync(resume(paused.at(-1).run_id, { data_dir }));
  assert.equal(events.find(e => e.type === 'attempt_started').data.attempt_count, 2);
  assert.equal((await replay(events, 'resume-source')).status, 0);
  assert.equal((await replay(events, 'resume-id')).status, 0);
  job.source.limits.max_total_attempts = 1;
  const bad = await replay(events, 'resume-source');
  assert.equal(bad.status, 1);
  assert.deepEqual(bad.records, []);
  events.at(-1).data.counts.attempts = 1;
  assert.equal((await replay(events, 'resume-id')).status, 1);
});

for (const stage of ['batch', 'strategy']) {
  test('S5.4 Python preserves v4 zero-attempt budget denials / ' + stage, async t => {
    const { run, job, replay } = await setup(t, ['/ok', '/status/404']);
    const events = await run();
    const [start, result, page, end] = events.splice(-4);
    assert.equal(start.type, 'attempt_started');
    assert.equal(result.type, 'attempt_result');
    // #16 reported an unstarted second page as failed instead of pending.
    events[0].data.adapter_version = 's54';
    if (stage === 'strategy') job.source.limits.max_total_attempts = 1;
    page.seq -= 2;
    Object.assign(page.data, { attempt_count: 0, http_status: null, final_url: null });
    Object.assign(page.data.error, { code: 'BUDGET_EXCEEDED', stage, attempt_count: 0, retryable: false });
    end.seq -= 2;
    Object.assign(end.data, { seq: end.seq, coverage: 'capped', stop_reason: 'page_budget', errors: { BUDGET_EXCEEDED: 1 } });
    Object.assign(end.data.counts, { attempts: 1, network_requests: 1 });
    const output = await replay([...events, page, end], 'jobs', stage === 'batch' ? 1 : 2);
    assert.equal(output.status, 3, output.error);
    assert.equal(output.records.length, 1);
  });
}

for (const mode of ['jobs', 'source', 'resume-source']) {
  test('S5.4 Python checks rows before delivery on each page / ' + mode, async t => {
    const { job, run, replay, data_dir } = await setup(t, ['/ok', '/items'], { max_records_per_page: 2 });
    Object.assign(job.source.extraction, { item_selector: 'h1', fields: { title: { selector: ':scope' } } });
    const restart = mode === 'resume-source';
    const initial = await run(2, restart ? new AbortController() : undefined);
    const events = restart ? await Array.fromAsync(resume(initial[0].run_id, { data_dir })) : initial;
    const valid = await replay(events, mode);
    assert.equal(valid.status, 0, valid.error);
    assert.equal(valid.records.length, restart ? 2 : 3);
    job.source.limits.max_records_per_page = 1;
    const bad = await replay(events, mode);
    assert.equal(bad.status, 1);
    assert.match(bad.error, /Invalid record/);
    assert.deepEqual(bad.records, valid.records.slice(0, -1));
    if (restart) assert.equal((await replay(events, 'resume-id')).status, 0);
  });
}

test('S5.4 Python checks a resumed page even when all rows were deduplicated', async t => {
  const { job, run, replay, data_dir } = await setup(t, ['/items?a', '/items?b'], { max_records_per_page: 2 });
  Object.assign(job.source.extraction, { item_selector: 'article', id_field: 'title' });
  const paused = await run(2, new AbortController());
  const rest = await Array.fromAsync(resume(paused[0].run_id, { data_dir }));
  assert.equal(rest.find(e => e.type === 'page_result').data.record_count, 2);
  assert.equal(rest.filter(e => e.type === 'record_committed').length, 0);
  assert.equal((await replay(rest, 'resume-source')).status, 0);
  job.source.limits.max_records_per_page = 1;
  const bad = await replay(rest, 'resume-source');
  assert.equal(bad.status, 1);
  assert.match(bad.error, /Invalid page result/);
});

test('S5.4 Python bounds old pages separately from visible rows on resume', async t => {
  const { job, run, replay, data_dir } = await setup(t, ['/items', '/ok'], { max_records_per_page: 2 });
  Object.assign(job.source.extraction, { item_selector: 'h1', fields: { title: { selector: ':scope' } } });
  const paused = await run(2, new AbortController());
  const rest = await Array.fromAsync(resume(paused[0].run_id, { data_dir }));
  const counts = rest.at(-1).data.counts;
  assert.equal(counts.succeeded_pages, 2);
  assert.equal(counts.records, 3);
  assert.equal((await replay(rest, 'resume-source')).status, 0);
  // One visible row leaves at most two from the previous page.
  counts.records++;
  assert.equal((await replay(rest, 'resume-source')).status, 1);
  delete job.source.limits;
  counts.records = defaults.max_records_per_page + 1;
  assert.equal((await replay(rest, 'resume-source')).status, 0);
  counts.records++;
  assert.equal((await replay(rest, 'resume-source')).status, 1);
  counts.records = 10001;
  assert.equal((await replay(rest, 'resume-id')).status, 0);
  counts.records++;
  assert.equal((await replay(rest, 'resume-id')).status, 1);
});

test('S5.4 Python refuses invalid per-page limits before publishing rows', async t => {
  const { job, run, replay } = await setup(t, ['/ok']);
  const events = await run();
  for (const value of [null, true, '1', 0, 1.5, 10001]) {
    job.source.limits.max_records_per_page = value;
    const bad = await replay(events);
    assert.equal(bad.status, 1);
    assert.deepEqual(bad.records, []);
    assert.match(bad.error, /Invalid max_records_per_page/);
  }
});
