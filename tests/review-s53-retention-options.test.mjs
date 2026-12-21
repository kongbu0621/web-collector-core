import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as sdk from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const { collect, executeCleanup, planCleanup, pruneLocal, readRun, resume, validateConfig } = sdk;
const invalid = { code: 'CONFIG_INVALID' };
const evidence = { raw: true, screenshot: false, max_files: 2, max_bytes: 4096, retain_seconds: 3600 };
const request = site => ({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] });
const config = extra => source({ respect_robots_txt: false, ...extra });
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 's53-options-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function implicit(object, key, kind) {
  const value = object[key];
  let reads = 0;
  if (kind === 'inherited' || kind === 'hidden inherited') {
    delete object[key];
    const prototype = Object.create(Object.getPrototypeOf(object));
    Object.defineProperty(prototype, key, { value, enumerable: kind === 'inherited' });
    Object.setPrototypeOf(object, prototype);
  } else if (kind === 'hidden') Object.defineProperty(object, key, { enumerable: false });
  else Object.defineProperty(object, key, { enumerable: true, get() {
    reads++;
    if (kind === 'throwing getter') throw new Error('Unexpected option read.');
    return value;
  } });
  return () => assert.equal(reads, 0, kind + ' ' + key);
}

const forms = ['inherited', 'hidden inherited', 'hidden', 'getter', 'throwing getter'];
for (const path of ['evidence', 'evidence.raw', 'evidence.screenshot', 'evidence.max_files', 'evidence.max_bytes',
  'evidence.retain_seconds', 'retention', 'retention.retain_days', 'retention.source_max_days',
  'session_ref', 'session_idle_seconds', 'session_clear_on_auth_failure']) {
  test('S5.3 source requires an explicit ' + path, () => {
    for (const kind of forms) {
      const input = config(path.startsWith('session') ?
        { session_ref: 'local', session_idle_seconds: 1, session_clear_on_auth_failure: true } :
        { mode: 'browser', evidence: { ...evidence, screenshot: true }, retention: { retain_days: 2, source_max_days: 1 } });
      const [field, key] = path.split('.');
      const unread = key ? implicit(input[field], key, kind) : implicit(input, field, kind);
      assert.throws(() => validateConfig(input), invalid, kind);
      unread();
    }
  });
}

test('S5.3 reading a source identifier cannot introduce a hidden capture policy', () => {
  const input = config();
  let reads = 0;
  Object.defineProperty(input, 'source_id', { enumerable: true, get() {
    reads++;
    Object.defineProperty(input, 'evidence', { value: evidence });
    return 'fixture';
  } });
  assert.throws(() => validateConfig(input), invalid);
  assert.equal(reads, 0);
});

test('S5.3 a nested read cannot change an already inspected evidence policy', () => {
  const policy = { ...evidence, raw: false, screenshot: true };
  const input = config({ mode: 'browser', evidence: policy });
  Object.defineProperty(input.allowed_hosts, 0, { get() {
    policy.raw = true;
    return '127.0.0.1';
  } });
  assert.equal(validateConfig(input).evidence.raw, false);
  assert.equal(policy.raw, true);
});

for (const mode of ['single', 'batch']) test('S5.3 implicit capture cannot dispatch / ' + mode, async t => {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const input = config({ evidence });
  implicit(input, 'evidence', 'inherited');
  assert.equal(validateConfig(JSON.parse(JSON.stringify(input))).evidence, undefined);
  const job = { source: input, request: request(site) };
  const first = { source: config({ source_id: 'first' }), request: { ...request(site), source_id: 'first' } };
  const events = mode === 'single' ? collect(job.request, { data_dir, source: input }) :
    sdk.collectMany([first, job], { data_dir });
  await assert.rejects(Array.fromAsync(events), invalid);
  assert.deepEqual(site.hits, []);
  assert.deepEqual(await readdir(data_dir), []);
});

test('S5.3 resume requires explicit capture even when the normalized source would match', async t => {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const original = config({ evidence });
  const events = await Array.fromAsync(collect(request(site), { data_dir, source: original, pause_signal: AbortSignal.abort() }));
  const id = events[0].run_id;
  assert.equal(events.at(-1).type, 'run_paused');
  const input = config({ evidence: { ...evidence } });
  implicit(input.evidence, 'raw', 'hidden');
  await assert.rejects(Array.fromAsync(resume(id, { data_dir, source: input })), invalid);
  assert.deepEqual(site.hits, []);
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  const rest = await Array.fromAsync(resume(id, { data_dir, source: original }));
  assert.equal(rest.find(e => e.type === 'page_result').data.evidence.files.length, 1);
  assert.equal(site.hits.length, 1);
});

for (const scope of ['run', 'session']) {
  const ids = scope === 'run' ? ['run_id'] : ['source_id', 'backend', 'session_ref'];
  for (const key of ['apply', 'data_dir', 'target', ...ids]) {
    test('S5.3 ' + scope + ' prune refuses hidden or computed ' + key + ' before deletion', async t => {
      const data_dir = await directory(t);
      const target = scope === 'run' ? { run_id: randomUUID() } : { source_id: 'fixture', backend: 'impit', session_ref: 'local' };
      const dir = scope === 'run' ? join(data_dir, 'runs', target.run_id) : join(data_dir, 'sessions', 'fixture', 'impit', 'local');
      const area = scope === 'run' ? join(dir, 'artifacts') : dir;
      await mkdir(area, { recursive: true });
      await writeFile(join(dir, 'writer.sqlite'), '');
      const file = scope === 'run' ? join(area, '1000000000000-' + randomUUID() + '.raw') : join(area, 'state.json');
      const text = scope === 'run' ? 'keep' : JSON.stringify({ schema_version: '1', binding: 'f'.repeat(64), expires_at: 1, state: {} });
      await writeFile(file, text);
      for (const kind of forms) {
        const opts = { data_dir, target: { ...target }, apply: true };
        const unread = implicit(ids.includes(key) ? opts.target : opts, key, kind);
        await assert.rejects(pruneLocal(opts), invalid, kind);
        unread();
        assert.equal(await readFile(file, 'utf8'), text);
      }
      const preview = await pruneLocal({ data_dir, target, apply: undefined });
      assert.equal(preview.removed, 0);
      assert.equal(preview.expired_files, 1);
      assert.equal((await pruneLocal(Object.freeze({ data_dir, target: Object.freeze(target), apply: true }))).removed, 1);
    });
  }
}

test('S5.3 full cleanup bounds the run selection before reading its elements', async t => {
  const data_dir = await directory(t);
  const ids = Array.from({ length: 1000 }, () => randomUUID());
  assert.equal((await planCleanup({ data_dir, run_ids: ids })).totals.candidates, 0);
  const excess = [...ids, randomUUID()];
  const unread = implicit(excess, '0', 'throwing getter');
  // Looking up the descriptor never invokes a getter. Observe that lookup
  // separately so a late rejection by the array schema cannot mask it.
  let inspected = 0;
  const oversized = new Proxy(excess, {
    getOwnPropertyDescriptor(target, key) {
      if (key === '0') inspected++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  for (const run_ids of [[], Array(1), oversized, null]) {
    await assert.rejects(planCleanup({ data_dir, run_ids }), invalid);
    if (process.platform === 'linux') await assert.rejects(executeCleanup({ data_dir, run_ids }), invalid);
  }
  unread();
  assert.equal(inspected, 0);
});

for (const key of ['data_dir', 'retain_days', 'run_ids', 'index', 'max_entries', 'signal']) {
  test('S5.3 full cleanup validates explicit ' + key + ' before scanning', async t => {
    const data_dir = await directory(t);
    for (const kind of forms) {
      const opts = { data_dir, run_ids: [randomUUID()], retain_days: 0, max_entries: 100, signal: new AbortController().signal };
      const unread = key === 'index' ? implicit(opts.run_ids, '0', kind) : implicit(opts, key, kind);
      await assert.rejects(planCleanup(opts), invalid, kind);
      if (process.platform === 'linux') await assert.rejects(executeCleanup(opts), invalid, kind);
      unread();
      assert.deepEqual(await readdir(data_dir), []);
    }
  });
}

test('S5.3 full cleanup cannot inherit an immediate expiry override for a completed run', async t => {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const events = await Array.fromAsync(collect(request(site), { data_dir, source: config({ evidence }) }));
  const id = events[0].run_id, path = join(data_dir, events.find(e => e.type === 'page_result').data.evidence.files[0].path);
  const original = await readFile(path), run_ids = Object.freeze([id]);
  const opts = Object.assign(Object.create({ retain_days: 0 }), { data_dir, run_ids });
  assert.equal((await planCleanup({ data_dir, run_ids })).totals.candidates, 0);
  if (process.platform === 'linux') await assert.rejects(executeCleanup(opts), invalid);
  await assert.rejects(planCleanup(opts), invalid);
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  const explicit = Object.assign(Object.create(null), { data_dir, run_ids, retain_days: 0 });
  assert.equal((await planCleanup(explicit)).totals.candidates, 1);
  if (process.platform === 'linux') assert.equal((await executeCleanup(explicit)).totals.deleted_runs, 1);
});

test('S5.3 frozen, null prototype and omitted options preserve JSON defaults', () => {
  const own = fields => Object.freeze(Object.assign(Object.create(null), fields));
  const raw = own(config({ evidence: own({ ...evidence, screenshot: undefined }), retention: own({ source_max_days: 3 }) }));
  const normalized = validateConfig(raw);
  assert.deepEqual(normalized.evidence, evidence);
  assert.deepEqual(normalized.retention, { source_max_days: 3, retain_days: 7 });
  assert.deepEqual(normalized, validateConfig(JSON.parse(JSON.stringify(raw))));
  assert.equal(validateConfig(config({ evidence: undefined, session_ref: undefined })).evidence, undefined);
});

for (const where of ['collect', 'batch job', 'batch index', 'batch options', 'batch limits']) {
  test('S5.3 reject implicit capture at the SDK boundary / ' + where, async t => {
    const data_dir = await directory(t), site = await fixture();
    t.after(() => site.close());
    for (const kind of forms) {
      const capture = config({ evidence });
      const jobs = [
        { source: config({ source_id: 'first' }), request: { ...request(site), source_id: 'first' } },
        { source: capture, request: request(site) },
      ];
      const options = where === 'collect' ? { data_dir, source: capture } : { data_dir, limits: { max_total_attempts: 4 } };
      const unread = where === 'batch index' ? implicit(jobs, '1', kind)
        : where === 'batch limits' ? implicit(options.limits, 'max_total_attempts', kind)
        : where === 'batch options' ? implicit(options, 'data_dir', kind)
        : implicit(where === 'collect' ? options : jobs[1], 'source', kind);
      const events = where === 'collect' ? collect(request(site), options) : sdk.collectMany(jobs, options);
      await assert.rejects(Array.fromAsync(events), invalid, kind);
      unread();
      assert.deepEqual(site.hits, []);
      assert.deepEqual(await readdir(data_dir), []);
    }
  });
}

async function pausedCapture(t) {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const original = config({ evidence });
  const events = await Array.fromAsync(collect(request(site), { data_dir, source: original, pause_signal: AbortSignal.abort() }));
  const summary = events.at(-1).data;
  assert.equal(summary.lifecycle_state, 'paused');
  const id = summary.run_id, dir = join(data_dir, 'runs', id);
  const before = await readFile(join(dir, 'events.jsonl'));
  async function verifyPaused() {
    assert.deepEqual(site.hits, []);
    assert.deepEqual(await readRun(id, { data_dir }), summary);
    assert.deepEqual(await readFile(join(dir, 'events.jsonl')), before);
    assert.ok(!(await readdir(dir)).includes('artifacts'));
  }
  return { id, data_dir, site, original, verifyPaused };
}

for (const where of ['source', 'request']) {
  test('S5.3 batch snapshots shared capture choices before reading the first ' + where, async t => {
    const data_dir = await directory(t), site = await fixture();
    t.after(() => site.close());
    const policy = { ...evidence, raw: false, screenshot: true };
    const jobs = ['first', 'second'].map(source_id => ({
      source: config({ source_id, mode: 'auto', allowed_backends: ['impit'], evidence: policy }),
      request: { ...request(site), source_id },
    }));
    const list = where === 'source' ? jobs[0].source.allowed_hosts : jobs[0].request.seed_urls;
    const initial = list[0];
    Object.defineProperty(list, '0', { get() { policy.raw = true; return initial; } });
    const rows = await Array.fromAsync(sdk.collectMany(jobs, { data_dir }));
    assert.equal(policy.raw, true);
    const pages = rows.filter(row => row.event.type === 'page_result');
    assert.deepEqual(pages.map(row => row.source_id).sort(), ['first', 'second']);
    for (const { event } of pages) {
      assert.equal(event.data.page_status, 'success');
      assert.deepEqual(event.data.evidence, { files: [], omitted: [{ kind: 'png', reason: 'not_applicable' }] });
      assert.deepEqual(await readdir(join(data_dir, 'runs', event.run_id, 'artifacts')), []);
      assert.equal((await readRun(event.run_id, { data_dir })).status, 'success');
    }
    assert.equal(site.hits.length, 2);
  });
}

test('S5.3 resume must not discard a supplied source and silently keep raw capture', async t => {
  const { id, data_dir, site, verifyPaused } = await pausedCapture(t);
  for (const kind of forms) {
    const options = { data_dir, source: config() };
    const unread = implicit(options, 'source', kind);
    await assert.rejects(Array.fromAsync(resume(id, options)), invalid, kind);
    unread();
    await verifyPaused();
  }
  const events = await Array.fromAsync(resume(id, { data_dir }));
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal(site.hits.length, 1);
});

for (const matches of [false, true]) {
  test('S5.3 resume checks the source as supplied before opening storage / initial match=' + matches, async t => {
    const { id, data_dir, site, original, verifyPaused } = await pausedCapture(t);
    const policy = { ...evidence, max_files: matches ? 2 : 1 };
    const iterator = resume(id, { data_dir, source: config({ evidence: policy }) });
    const first = iterator.next();
    // Reuse the caller's object while reopening the journal. This cannot
    // approve a mismatched policy or invalidate an already matching policy.
    policy.max_files = matches ? 1 : 2;
    let events;
    if (matches) {
      assert.equal((await first).value.type, 'run_resumed');
      events = await Array.fromAsync(iterator);
    } else {
      try { await assert.rejects(first, { code: 'RESUME_INCOMPATIBLE' }); }
      finally { await iterator.return(); }
      await verifyPaused();
      events = await Array.fromAsync(resume(id, { data_dir, source: original }));
    }
    assert.equal(events.at(-1).data.status, 'success');
    assert.equal(events.find(e => e.type === 'page_result').data.evidence.files.length, 1);
    assert.equal(site.hits.length, 1);
  });
}
