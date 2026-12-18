import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { collectMany, readRun, resume, sourceSchema, validateConfig } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const invalid = { code: 'CONFIG_INVALID' };
const nested = sourceSchema.shape.limits.unwrap();

for (const kind of ['inherited', 'hidden prototype', 'hidden own', 'getter', 'throwing getter']) {
  test('S5.4 every source budget requires an explicit data field / ' + kind, async () => {
    for (const [key, value] of Object.entries(nested.parse({}))) {
      let reads = 0;
      const limits = {};
      if (kind === 'inherited' || kind === 'hidden prototype') {
        Object.setPrototypeOf(limits, Object.defineProperty({}, key, { value, enumerable: kind === 'inherited' }));
      } else if (kind === 'hidden own') Object.defineProperty(limits, key, { value });
      else Object.defineProperty(limits, key, { enumerable: true, get() {
        reads++;
        if (kind === 'throwing getter') throw new Error('unexpected read');
        return value;
      } });
      const input = source({ limits });
      assert.equal(sourceSchema.safeParse(input).success, false, key);
      assert.equal((await sourceSchema.safeParseAsync(input)).success, false, key);
      assert.equal(nested.safeParse(limits).success, false, key);
      assert.throws(() => validateConfig(input), invalid);
      assert.equal(reads, 0);
    }
  });
}

test('S5.4 source budget defaults, explicit undefined and replacement shapes remain usable', () => {
  const config = source({ limits: Object.freeze(Object.assign(Object.create(null), {
    max_total_attempts: 1, min_interval_ms: undefined,
  })) });
  const parsed = sourceSchema.parse(config);
  assert.equal(parsed.limits.max_total_attempts, 1);
  assert.equal(parsed.limits.min_interval_ms, 1000);
  assert.deepEqual(sourceSchema.encode(parsed), parsed);
  assert.deepEqual(validateConfig(config), validateConfig(JSON.parse(JSON.stringify(config))));
  assert.deepEqual(nested.parse({}), sourceSchema.parse(source({ limits: undefined })).limits);
  assert.equal(sourceSchema.extend({ limits: z.literal('custom') }).parse(source({ limits: 'custom' })).limits, 'custom');
  assert.equal(sourceSchema.safeParse(source({ limits: { typo: 1 } })).success, false);
});

for (const [name, schema] of [
  ['base', sourceSchema], ['partial', sourceSchema.partial()], ['clone', sourceSchema.clone()],
  ['extend', sourceSchema.extend({ x: z.number().optional() })],
]) {
  test('S5.4 pin source limits before reading nested settings / ' + name, () => {
    const limits = { max_total_attempts: 1, min_interval_ms: 1000 };
    const input = source({ limits });
    Object.defineProperty(input.allowed_hosts, 0, { get() {
      limits.max_total_attempts = 2;
      limits.min_interval_ms = 0;
      return '127.0.0.1';
    } });
    const parsed = schema.parse(input);
    assert.equal(limits.max_total_attempts, 2);
    assert.equal(parsed.limits.max_total_attempts, 1);
    assert.equal(parsed.limits.min_interval_ms, 1000);
  });
}

async function setup(t, limits) {
  const data_dir = await mkdtemp(join(tmpdir(), 'batch-budgets-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const jobs = ['one', 'two'].map(source_id => ({
    source: source({ source_id, respect_robots_txt: false, limits }),
    request: { schema_version: '4', source_id, seed_urls: [site.base + '/ok?' + source_id, site.base + '/ok?extra'] },
  }));
  return { jobs, site, data_dir };
}

test('S5.4 a hidden limit on the final job rejects the batch before any run opens', async t => {
  const { data_dir, site, jobs } = await setup(t, {});
  jobs[1].source.limits = Object.create({ min_interval_ms: 0, max_total_attempts: 3000 });
  await assert.rejects(Array.fromAsync(collectMany(jobs, { data_dir })), invalid);
  assert.deepEqual(site.hits, []);
  assert.deepEqual(await readdir(data_dir), []);
});

for (const where of ['source', 'request']) for (const pause of [false, true]) {
  test('S5.4 shared attempt budget survives first ' + where + ' parse / ' + (pause ? 'resume' : 'live'), async t => {
    const limits = { min_interval_ms: 0, max_total_attempts: 1 };
    const { data_dir, site, jobs } = await setup(t, limits);
    const list = where === 'source' ? jobs[0].source.allowed_hosts : jobs[0].request.seed_urls;
    const initial = list[0];
    Object.defineProperty(list, 0, { get() { limits.max_total_attempts = 2; return initial; } });
    const batch = await Array.fromAsync(collectMany(jobs, { data_dir, limits: { max_total_attempts: 4 },
      pause_signal: pause ? AbortSignal.abort() : undefined }));
    assert.equal(limits.max_total_attempts, 2);
    if (pause) assert.equal(site.hits.length, 0);
    const completed = [];
    for (const id of ['one', 'two']) {
      let events = batch.filter(row => row.source_id === id).map(row => row.event);
      if (pause) {
        assert.equal(events.at(-1).type, 'run_paused');
        events = await Array.fromAsync(resume(events[0].run_id, { data_dir }));
      }
      completed.push(events.at(-1));
    }
    const paths = site.hits.map(x => x.url).sort();
    t.diagnostic('server requests ' + paths.join(', '));
    assert.deepEqual(paths, ['/ok?one', '/ok?two']);
    for (const { data, run_id } of completed) {
      assert.equal(data.counts.attempts, 1);
      assert.equal(data.counts.network_requests, 1);
      assert.equal(data.stop_reason, 'max_total_attempts');
      assert.deepEqual(await readRun(run_id, { data_dir }), data);
    }
  });
}
