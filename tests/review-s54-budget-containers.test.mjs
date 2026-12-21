import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { collect, collectMany, readRun, resume, sourceSchema, validateConfig } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const invalid = { code: 'CONFIG_INVALID' };
const cap = { max_total_attempts: 1 };
const containers = {
  map: () => new Map(Object.entries(cap)),
  promise: () => Promise.resolve(cap),
  iterator: () => Object.entries(cap).values(),
  wrapped: () => new Proxy(new Map(Object.entries(cap)), {}),
};

async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 's54-limits-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const jobs = ['one', 'two'].map(source_id => ({
    source: source({ source_id, respect_robots_txt: false }),
    request: { schema_version: '4', source_id, seed_urls: [site.base + '/ok?' + source_id] },
  }));
  return { jobs, data_dir, site };
}

for (const [kind, make] of Object.entries(containers)) for (const scope of ['batch', 'source']) {
  test('S5.4 ' + scope + ' limits cannot silently default / ' + kind, async t => {
    const { jobs, data_dir, site } = await setup(t);
    const options = { data_dir };
    if (scope === 'batch') options.limits = make();
    else jobs[1].source.limits = make();
    for (const pause_signal of [undefined, AbortSignal.abort()]) {
      // The last job must fail before the first can publish even run_started.
      const stream = collectMany(jobs, { ...options, pause_signal });
      try { await assert.rejects(stream.next(), invalid); }
      finally { await stream.return(); }
      assert.deepEqual(await readdir(data_dir), []);
      assert.equal(site.hits.length, 0);
    }
  });
}

for (const [kind, values] of [
  ['collections', [new Map(), new Set(), new WeakMap(), new WeakSet(), Object.assign(containers.map(), { min_interval_ms: 0 })]],
  ['boxed and binary values', [Object(1), Object(false), new Date(), new Uint8Array(), new ArrayBuffer(0), new DataView(new ArrayBuffer(0))]],
  ['other realms', runInNewContext('[new Map([["max_total_attempts",1]]), Promise.resolve({max_total_attempts:1}), new Set([1])]')],
  ['detached prototypes', [Object.setPrototypeOf(containers.map(), null), Object.setPrototypeOf(containers.promise(), null)]],
]) {
  test('S5.4 limit schema rejects ' + kind + ' before applying defaults', async () => {
    const nested = sourceSchema.shape.limits.unwrap();
    for (const limits of values) {
      const raw = source({ limits });
      assert.equal(nested.safeParse(limits).success, false);
      assert.equal(sourceSchema.safeParse(raw).success, false);
      assert.equal((await sourceSchema.safeParseAsync(raw)).success, false);
      assert.throws(() => validateConfig(raw), invalid);
    }
  });
}

for (const key of ['then', Symbol.iterator, Symbol.asyncIterator]) {
  test('S5.4 reject a budget without invoking its ' + String(key) + ' getter', async () => {
    let reads = 0;
    const limits = Object.create(Object.defineProperty({}, key, { get() {
      reads++;
      throw new Error('unexpected protocol read');
    } }));
    const input = source({ limits });
    assert.equal(sourceSchema.safeParse(input).success, false);
    assert.equal((await sourceSchema.safeParseAsync(input)).success, false);
    assert.throws(() => validateConfig(input), invalid);
    assert.equal(reads, 0);
  });
}

test('S5.4 explicit field records preserve limits across prototypes and realms', async t => {
  const { jobs, data_dir, site } = await setup(t);
  class Limits { max_total_attempts = 1; }
  const choices = [new Limits(), Object.freeze({ ...cap }), Object.assign(Object.create(null), cap),
    runInNewContext('({max_total_attempts:1})'), Object.fromEntries(containers.map()), await containers.promise()];
  for (const limits of choices) {
    assert.equal(validateConfig(source({ limits })).limits.max_total_attempts, 1);
  }
  const all = await Array.fromAsync(collectMany(jobs, { data_dir, limits: new Limits() }));
  const ends = all.filter(row => row.event.type === 'run_finished').map(row => row.event.data);
  assert.equal(ends.length, 2);
  assert.equal(ends.reduce((n, end) => n + end.counts.attempts, 0), 1);
  assert.equal(site.hits.length, 1);
});

test('S5.4 invalid policy on resume cannot match the default source or change its journal', async t => {
  const { jobs: [job], data_dir, site } = await setup(t);
  delete job.source.limits;
  const batch = await Array.fromAsync(collectMany([job], { data_dir, pause_signal: AbortSignal.abort() }));
  const end = batch.at(-1).event.data;
  const db = join(data_dir, 'runs', end.run_id, 'run.sqlite');
  const original = await readFile(db);
  for (const make of Object.values(containers)) {
    const options = { data_dir, source: { ...job.source, limits: make() } };
    await assert.rejects(Array.fromAsync(resume(end.run_id, options)), invalid);
    assert.deepEqual(await readFile(db), original);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    assert.equal(site.hits.length, 0);
  }
  const events = await Array.fromAsync(resume(end.run_id, { data_dir, source: job.source }));
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal(site.hits.length, 1);
});

test('S5.4 single collect also rejects a misplaced budget container', async t => {
  const { jobs: [job], data_dir, site } = await setup(t);
  for (const limits of [containers.map(), containers.promise()]) {
    await assert.rejects(Array.fromAsync(collect(job.request, { data_dir, source: { ...job.source, limits } })), invalid);
  }
  assert.deepEqual(await readdir(data_dir), []);
  assert.equal(site.hits.length, 0);
});

test('S5.4 derived schemas can still declare then as a data field', async () => {
  const custom = sourceSchema.extend({ then: z.string() });
  const input = source({ then: 'ordinary' });
  assert.equal(custom.parse(input).then, 'ordinary');
  assert.equal((await custom.parseAsync(input)).then, 'ordinary');
  assert.equal(sourceSchema.safeParse(input).success, false);
});

test('S5.4 the same guard keeps a source retention cap from disappearing', async t => {
  const retention = new Map([['source_max_days', 0]]);
  const input = source({ retention });
  assert.equal(sourceSchema.safeParse(input).success, false);
  assert.throws(() => validateConfig(input), invalid);
  assert.equal(validateConfig({ ...input, retention: Object.fromEntries(retention) }).retention.source_max_days, 0);
  const { jobs: [job], data_dir, site } = await setup(t);
  const evidence = { raw: true, screenshot: false, max_files: 2, max_bytes: 4096, retain_seconds: 60 };
  for (const policy of [retention, Promise.resolve(Object.fromEntries(retention)), Object.fromEntries(retention)]) {
    job.source = { ...job.source, evidence, retention: policy };
    await assert.rejects(Array.fromAsync(collectMany([job], { data_dir })), invalid);
  }
  assert.deepEqual(await readdir(data_dir), []);
  assert.equal(site.hits.length, 0);
  job.source.retention = { source_max_days: 1 };
  const batch = await Array.fromAsync(collectMany([job], { data_dir }));
  const page = batch.find(row => row.event.type === 'page_result').event;
  assert.equal(page.data.evidence.files.length, 1);
  assert.equal(site.hits.length, 1);
});
