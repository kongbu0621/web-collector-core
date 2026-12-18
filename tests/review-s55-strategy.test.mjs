import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { collect, readRun, resume } from '../dist/index.js';
import { eventSchema } from '../dist/contracts/schemas.js';
import { fixture, source } from './fixture.mjs';

const run = promisify(execFile);
const python = process.platform === 'win32' ? 'python' : 'python3';
const result = (events, n = 1) => events.find(e => e.type === 'attempt_result' && e.data.attempt_count === n).data;
const page = events => events.find(e => e.type === 'page_result').data;
const lines = text => text.split('\n').filter(Boolean).map(JSON.parse);

// Keep attempt, result and page mutually consistent. A consumer matching
// only those three copies cannot detect a forbidden backend transition.
function replaceBackend(events, n, backend) {
  for (const { data } of events) if (data.attempt_count === n) {
    data.backend = backend;
    if (data.error) data.error.backend = backend;
  }
}

async function sample(t, path, mode, options = {}) {
  const site = await fixture();
  t.after(site.close);
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-strategy-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const recovering = mode === 'resume' || mode === 'id';
  const config = source({ schema_version: '4', respect_robots_txt: false,
    limits: { min_interval_ms: 0, retry_transient_errors: true, retry_base_ms: 1,
      http_timeout_ms: 10000, run_timeout_ms: 60000, ...options.limits },
    ...(options.backends ? { mode: 'auto', allowed_backends: options.backends } : {}) });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [path].flat().map(p => site.base + p) };
  let events = await Array.fromAsync(collect(request, { source: config, data_dir,
    ...(recovering ? { pause_signal: AbortSignal.abort() } : {}) }));
  const id = events[0].run_id;
  if (recovering) {
    assert.equal(events.at(-1).type, 'run_paused');
    events = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(events[0].type, 'run_resumed');
  }
  const summary = events.at(-1).data;
  assert.deepEqual(await readRun(id, { data_dir }), summary);
  assert.ok(events.every(e => eventSchema.safeParse(e).success));
  const exit = { success: 0, partial: 3, failed: 4 }[summary.status];
  const cli = join(data_dir, 'replay.mjs'), input = join(data_dir, 'input.json');
  async function replay(stream, expected) {
    const batch = mode === 'batch';
    const items = batch ? stream.map(event => ({ source_id: config.source_id, event })) : stream;
    const text = items.map(e => JSON.stringify(e)).join('\n') + '\n';
    await writeFile(cli, 'process.stdout.write(' + JSON.stringify(text) + ');process.exitCode=' + exit + ';');
    await writeFile(input, JSON.stringify(batch ? { jobs: [{ source: expected, request }] } : expected));
    const args = ['examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir];
    if (recovering) args.push('--run-id', id);
    if (mode !== 'id') args.push(batch ? '--jobs' : '--source', input);
    return run(python, args, { timeout: 15000 }).catch(error => error);
  }
  await t.test('unaltered CLI stream', async () => {
    const control = await replay(events, config);
    assert.equal(control.code ?? 0, exit, control.stderr);
    assert.deepEqual(lines(control.stdout), events.filter(e => e.type === 'record_committed').map(e => e.data));
    assert.deepEqual(JSON.parse(control.stderr), mode === 'batch' ? { [config.source_id]: summary } : summary);
  });
  async function reject(mutate, schemaValid = true) {
    const copy = structuredClone(events), expected = structuredClone(config);
    mutate(copy, expected);
    assert.equal(copy.every(e => eventSchema.safeParse(e).success), schemaValid);
    const bad = await replay(copy, expected);
    assert.equal(bad.stdout, '', 'no record may escape after a contradictory attempt');
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /RuntimeError: Invalid (attempt|failed page)/);
  }
  return { events, reject, replay, config };
}

for (const mode of ['single', 'batch', 'resume', 'id']) {
  test('S5.5 Python follows transient retry decisions / ' + mode, async t => {
    const { events, reject } = await sample(t, '/retry-once', mode, { backends: ['impit', 'chromium'] });
    assert.equal(result(events).error.code, 'HTTP_ERROR');
    assert.equal(result(events, 2).outcome, 'valid');
    assert.equal(page(events).record_count, 1);
    await t.test('permanent HTTP failure', () => reject(e => {
      result(e).error.retryable = false;
      result(e).not_before = null;
    }));
    await t.test('retry disabled', () => reject((e, config) => {
      config.limits.retry_transient_errors = false;
      result(e).not_before = null;
    }));
    await t.test('transient failure must keep backend', () => reject(e => replaceBackend(e, 2, 'chromium')));
    await t.test('blocked must not retry in place', () => reject(e => {
      Object.assign(result(e).error, { code: 'BLOCKED', retryable: false });
      result(e).not_before = null;
    }));
    await t.test('unknown backend', () => reject(e => replaceBackend(e, 2, 'unknown'), false));
    await t.test('negative duration', () => reject(e => result(e, 2).duration_ms = -1, false));
    await t.test('missing browser version', () => reject(e => delete result(e, 2).browser_version, false));
    await t.test('invalid retry metadata', () => reject(e => result(e).error.retry_after_ms = -1, false));
    await t.test('extra field on attempt start', () => reject(e => e.find(x => x.type === 'attempt_started').data.extra = true, false));
    await t.test('unknown error classification', () => reject(e => {
      result(e).error.code = 'UNKNOWN_FAILURE';
      result(e).not_before = null;
    }, false));
  });
}

for (const mode of ['batch', 'resume', 'id']) {
  test('S5.5 Python follows ordered automatic fallback / ' + mode, async t => {
    const { events, reject } = await sample(t, '/ok', mode, { backends: ['chromium', 'camoufox', 'impit'] });
    assert.equal(result(events).error.code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(result(events, 2).error.code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(result(events, 3).outcome, 'valid');
    await t.test('cannot revisit a backend', () => reject(e => replaceBackend(e, 3, 'chromium')));
    await t.test('permanent denial cannot fall back', () => reject(e => result(e, 2).error.code = 'POLICY_DENIED'));
    if (mode !== 'id') {
      await t.test('configured first choice', () => reject((_, config) => config.allowed_backends.reverse()));
      await t.test('configured next choice', () => reject((_, config) => config.allowed_backends = ['chromium', 'impit', 'camoufox']));
      await t.test('fixed mode ignores auto order', () => reject((_, config) => config.mode = 'browser'));
    }
  });
}

for (const mode of ['single', 'batch', 'id']) {
  test('S5.5 Python reconciles failures with the final attempt / ' + mode, async t => {
    const { events, reject } = await sample(t, '/status/404', mode);
    assert.equal(result(events).error.code, 'HTTP_ERROR');
    assert.equal(events.at(-1).data.status, 'failed');
    await t.test('different final cause despite matching counts', () => reject(e => {
      page(e).error.code = 'NETWORK_ERROR';
      e.at(-1).data.errors = { NETWORK_ERROR: 1 };
    }));
    await t.test('contradictory stage', () => reject(e => page(e).error.stage = 'batch'));
    await t.test('wrong validation classification', () => reject(e => page(e).validation = 'invalid'));
    await t.test('failed page reports discovery', () => reject(e => {
      page(e).discovery.duplicates = e.at(-1).data.discovery.duplicates = 1;
    }));
    if (mode !== 'id') await t.test('HTTP mode cannot use a browser', () => reject(e => replaceBackend(e, 1, 'camoufox')));
  });
}

test('S5.5 Python allows strategy budget to supersede retryable failure', async t => {
  const { events, reject } = await sample(t, '/status/503', 'batch', { limits: { max_attempts_per_request: 1 } });
  assert.equal(result(events).error.code, 'HTTP_ERROR');
  assert.equal(page(events).error.stage, 'strategy');
  await t.test('permanent failure cannot turn into a strategy limit', () => reject(e => {
    result(e).error.retryable = false;
    result(e).not_before = null;
  }));
  await t.test('strategy limit is not exhausted', () => reject((_, config) => config.limits.max_attempts_per_request = 2));
});

test('S5.5 Python uses a single backend order across pages even on ID-only resume', async t => {
  const { events, reject } = await sample(t, ['/status/404', '/ok'], 'id');
  assert.equal(events.at(-1).data.status, 'partial');
  await t.test('a new page must start at the same backend', () => reject(e => {
    const second = e.filter(x => x.type === 'page_result')[1].data.request_id;
    replaceBackend(e.filter(x => x.data.request_id === second), 1, 'camoufox');
  }));
});

test('S5.5 Python bounds hidden attempts on ID-only resume without assuming defaults', async t => {
  const { events, replay, config } = await sample(t, '/ok', 'id');
  function resumed(n, pages = 1, attempts = n, elapsed = 3600000, atDeadline = false) {
    const stream = structuredClone(events);
    if (atDeadline) stream[0].data.elapsed_ms = elapsed;
    for (const e of stream) if ('attempt_count' in e.data) e.data.attempt_count = n;
    const end = stream.at(-1).data;
    end.elapsed_ms = elapsed;
    Object.assign(end.counts, { attempts, requested_pages: Math.min(pages, 1000), unique_pages: pages,
      succeeded_pages: pages, network_requests: attempts });
    end.discovery.enqueued = pages - end.counts.requested_pages;
    return stream;
  }
  for (const [label, args] of [
    ['maximum request attempts', [10]], ['maximum cumulative attempts', [10, 300, 3000]],
    ['maximum completed pages', [1, 1000, 1000]],
  ]) await t.test(label, async () => {
    const stream = resumed(...args);
    const control = await replay(stream, config);
    assert.equal(control.code ?? 0, 0, control.stderr);
    assert.deepEqual(JSON.parse(control.stderr), stream.at(-1).data);
  });
  for (const [label, args, beforeRecord] of [
    ['attempt beyond all possible policies', [11], true],
    ['invented attempt on a visible page', [1, 1, 2]],
    ['impossible attempts on a hidden page', [1, 2, 12]],
    ['missing attempt for a hidden success', [1, 2, 1]],
    ['source attempt ceiling', [1, 301, 3001]],
    ['source page ceiling', [1, 1001, 1001]],
    ['source elapsed ceiling', [1, 1, 1, 3600001]],
    ['no new start at the maximum deadline', [1, 1, 1, 3600000, true], true],
  ]) await t.test(label, async () => {
    const stream = resumed(...args);
    assert.ok(stream.every(e => eventSchema.safeParse(e).success));
    const bad = await replay(stream, config);
    assert.deepEqual(lines(bad.stdout), beforeRecord ? [] : [stream.find(e => e.type === 'record_committed').data]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /RuntimeError: (Invalid|Inconsistent|Event counts|Attempt after)/);
  });
});
