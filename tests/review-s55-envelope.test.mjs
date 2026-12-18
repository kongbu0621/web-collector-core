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
const record = events => events.find(e => e.type === 'record_committed');
const output = text => text.split('\n').filter(Boolean).map(JSON.parse);

async function sample(t, recovering = false) {
  const site = await fixture();
  t.after(site.close);
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-envelope-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const config = source({ schema_version: '4', respect_robots_txt: false });
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [site.base + '/ok'] };
  let events = await Array.fromAsync(collect(request, { source: config, data_dir,
    ...(recovering ? { pause_signal: AbortSignal.abort() } : {}) }));
  const id = events[0].run_id;
  if (recovering) {
    assert.equal(events.at(-1).type, 'run_paused');
    events = await Array.fromAsync(resume(id, { data_dir }));
    assert.equal(events[0].type, 'run_resumed');
  }
  assert.equal(events.at(-1).data.status, 'success');
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  assert.ok(events.every(e => eventSchema.safeParse(e).success));
  const cli = join(data_dir, 'stream.mjs'), input = join(data_dir, 'input.json');
  async function replay(stream, { batch = false, code = 0, wrap = item => item } = {}) {
    const items = batch ? stream.map(event => event.type === 'error' ? event : wrap({ source_id: config.source_id, event })) : stream;
    const text = items.map(e => JSON.stringify(e)).join('\n') + '\n';
    await writeFile(cli, 'process.stdout.write(' + JSON.stringify(text) + ');process.exitCode=' + code + ';');
    await writeFile(input, JSON.stringify(batch ? { jobs: [{ source: config, request }] } : config));
    const args = ['examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir];
    if (recovering) args.push('--run-id', id);
    else args.push(batch ? '--jobs' : '--source', input);
    return run(python, args, { timeout: 15000 });
  }
  return { events, replay };
}

function rejected(promise, prefix = []) {
  return assert.rejects(promise, e => {
    assert.deepEqual(output(e.stdout), prefix);
    assert.equal(e.code, 1);
    assert.match(e.stderr, /RuntimeError: (Invalid|Unexpected|Inconsistent|Event counts and terminal result disagree)/);
    return true;
  });
}

test('S5.5 Python validates event and record metadata before forwarding', async t => {
  const { events, replay } = await sample(t);
  for (const [label, mutate] of Object.entries({
    'missing event time': e => delete record(e).timestamp,
    'invalid event date': e => e[1].timestamp = '1900-02-29T00:00:00Z',
    'extra envelope field': e => record(e).extra = true,
    'consistent non-UUID': e => {
      for (const item of e) {
        item.run_id = 'wrong';
        if ('run_id' in item.data) item.data.run_id = 'wrong';
      }
      e.at(-1).data.output = { records: 'runs/wrong/records.jsonl', events: 'runs/wrong/events.jsonl' };
    },
    'hash algorithm': e => e[0].data.hash_algorithm = 'other',
    'normalization version': e => e[0].data.normalization_version = 'other',
    'invalid source version': e => e[0].data.source_version = 'invalid version',
    'wrong start state': e => e[0].data.lifecycle_state = 'paused',
    'missing versions': e => delete e[0].data.versions,
    'invalid component version': e => e[0].data.versions.runtime = 42,
    'missing collection time': e => delete record(e).data.collected_at,
    'invalid day': e => record(e).data.collected_at = '2025-02-29T00:00:00Z',
    'missing seconds': e => record(e).data.collected_at = '2024-02-29T00:00Z',
    'non-UTC offset': e => record(e).data.collected_at = '2024-02-29T00:00:00+00:00',
    'missing nullable field': e => delete record(e).data.published_at,
    'unexpected publication time': e => record(e).data.published_at = e[0].timestamp,
    'unexpected forwarded data': e => record(e).data.extra = { arbitrary: true },
  })) await t.test(label, async () => {
    const copy = structuredClone(events);
    mutate(copy);
    assert.ok(copy.some(e => !eventSchema.safeParse(e).success));
    await rejected(replay(copy, { batch: true }));
  });
  await t.test('valid version inconsistent with default source', async () => {
    const copy = structuredClone(events);
    copy[0].data.source_version = '2';
    assert.ok(eventSchema.safeParse(copy[0]).success);
    await rejected(replay(copy));
  });
  await t.test('extra batch field', () => rejected(replay(events, { batch: true, wrap: item => ({ ...item, extra: 1 }) })));
  await t.test('SDK-valid UTC dates and historical start', async () => {
    const copy = structuredClone(events);
    copy[0].timestamp = '0000-02-29T23:59:59Z';
    delete copy[0].data.source_adapter;
    record(copy).data.collected_at = '1960-02-29T01:02:03.123456789Z';
    assert.ok(copy.every(e => eventSchema.safeParse(e).success));
    assert.deepEqual(output((await replay(copy)).stdout), [record(copy).data]);
  });
});

test('S5.5 Python validates metadata even when resume omits the source', async t => {
  const { events, replay } = await sample(t, true);
  assert.deepEqual(output((await replay(events)).stdout), [record(events).data]);
  for (const [label, mutate] of Object.entries({
    'source syntax': e => record(e).data.source_id = 'not valid',
    'epoch syntax': e => e[0].data.epoch = 'invalid',
    'missing config hash': e => delete e[0].data.config_hash,
    'impossible prior state': e => e[0].data.previous_state = 'completed',
  })) await t.test(label, async () => {
    const copy = structuredClone(events);
    mutate(copy);
    assert.ok(copy.some(e => !eventSchema.safeParse(e).success));
    await rejected(replay(copy));
  });
});

test('S5.5 Python rejects invalid terminal metadata after a valid prefix', async t => {
  const { events, replay } = await sample(t);
  for (const [label, mutate] of Object.entries({
    'invalid completion time': s => s.finished_at = true,
    'missing cooldown field': s => delete s.not_before,
    'cooldown missing seconds': s => s.not_before = '2030-01-01T00:00Z',
    'non-null cursor': s => s.next_cursor = 'next',
    'missing output': s => delete s.output,
    'mismatched run path': s => s.output.events = 'runs/other/events.jsonl',
    'extra summary field': s => s.extra = 1,
    'extra count': s => s.counts.extra = 1,
    'extra discovery field': s => s.discovery.extra = 1,
  })) await t.test(label, async () => {
    const copy = structuredClone(events);
    mutate(copy.at(-1).data);
    await rejected(replay(copy), [record(events).data]);
  });
});

test('S5.5 Python treats a CLI error as final across the entire stream', async t => {
  const { events, replay } = await sample(t);
  const failure = { schema_version: '4', type: 'error', seq: null, run_id: null,
    error: { code: 'STORAGE_ERROR', stage: 'storage', message: 'failure', retryable: false,
      attempt_count: 0, backend: null, retry_after_ms: null } };
  for (const batch of [false, true]) {
    await t.test('error before record / batch=' + batch, async () => {
      const copy = [...events];
      copy.splice(copy.indexOf(record(copy)), 0, failure);
      await rejected(replay(copy, { batch, code: 4 }));
    });
  }
  await t.test('second error', () => rejected(replay([failure, failure], { code: 4 })));
  await t.test('invalid error envelope', () => rejected(replay([{ type: 'error' }], { code: 4 })));
  await t.test('legitimate late failure keeps original exit and prefix', () =>
    assert.rejects(replay([...events, failure], { batch: true, code: 4 }), e => {
      assert.equal(e.code, 4);
      assert.deepEqual(output(e.stdout), [record(events).data]);
      assert.match(e.stderr, /inspect local state/i);
      return true;
    }));
});
