import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { hash } from '../dist/contracts/hash.js';
import { RunStore } from '../dist/storage/run-store.js';
import { discoveryFixture, discoverySource, jsonExtraction } from './discovery-fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const prefix = 'pagination_next:';
const counter = 'pagination_next_count';
const loop = ['/loop?page=1', '/loop?page=2', '/detail/spare'];

async function setup(t, paths, scope, json = false) {
  const site = await discoveryFixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-duplicate-next-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const discovery = json ? { json_cursor: { path: ['next_cursor'], parameter: 'cursor' } } : { next_selector: '.next' };
  const source = discoverySource({ respect_robots_txt: false, ...(json ? { extraction: jsonExtraction } : {}),
    discovery: { ...discovery, include_path_prefixes: scope } });
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: paths.map(p => site.base + p) };
  const events = [], options = { data_dir };
  const id = () => events[0].run_id;
  const file = name => join(data_dir, 'runs', id(), name);
  const pause = new AbortController();
  async function run(pauseAtFirstPage = false) {
    for await (const e of collect(request, { source, data_dir, pause_signal: pause.signal })) {
      events.push(e);
      if (pauseAtFirstPage && e.type === 'page_result') pause.abort();
    }
  }
  return { site, options, run, events, id, file };
}

function changeTarget(ctx) {
  const db = new DatabaseSync(ctx.file('run.sqlite'));
  try {
    const [parent, , target] = db.prepare('SELECT id FROM jobs ORDER BY position').all().map(row => row.id);
    // The spare seed is a valid request. It cannot be a discovered next page.
    const put = db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)');
    put.run(prefix + parent, JSON.stringify({ target, checksum: hash([parent, target]) }));
    put.run(counter, '1');
  } finally { db.close(); }
}

for (const [name, paths, scope] of [
  ['HTML', loop, ['/loop']],
  ['redirect', ['/redirect-list', '/redirect-list', '/content/two', '/detail/spare'], ['/other/', '/content/']],
  ['cursor', ['/json-cursor', '/json-cursor?cursor=0', '/json-detail/1'], ['/json-cursor']],
]) {
  test('RF3 stored next requires discovery scope for ' + name, async t => {
    const ctx = await setup(t, paths, scope, name === 'cursor');
    const { run, id, events, site, file, options } = ctx;
    await run(true);
    const state = events.at(-1).data;
    assert.equal(state.lifecycle_state, 'paused');
    assert.equal(state.discovery.duplicates, 1);
    assert.deepEqual(await readRun(id(), options), state);
    assert.equal((await exportRun(id(), { ...options, format: 'json' })).records, 1);
    changeTarget(ctx);
    const files = () => Promise.all(['run.sqlite', 'state.json', 'events.jsonl', 'records.jsonl'].map(n => readFile(file(n))));
    const before = await files(), hits = [...site.hits];
    await assert.rejects(readRun(id(), options), storage);
    await assert.rejects(exportRun(id(), { ...options, format: 'json' }), storage);
    await assert.rejects(Array.fromAsync(resume(id(), options)), storage);
    assert.deepEqual(site.hits, hits);
    assert.deepEqual(await files(), before);
  });
}

test('RF3 stored next protects a completed run from cleanup when its target is outside scope', async t => {
  const ctx = await setup(t, ['/pages', '/pages?page=2', '/detail/spare'], ['/pages']);
  await ctx.run();
  const options = { ...ctx.options, run_ids: [ctx.id()], retain_days: 0 };
  const reason = async () => (await planCleanup(options)).entries.find(e => e.run_id === ctx.id()).reason;
  assert.equal(await reason(), 'expired');
  changeTarget(ctx);
  assert.equal(await reason(), 'invalid_journal');
});

test('RF3 stored next permits a separate seed outside discovery scope and preserves the loop', async t => {
  const { run, site, options, id } = await setup(t, loop, ['/loop']);
  await run(true);
  const rest = await Array.fromAsync(resume(id(), options));
  const state = await readRun(id(), options);
  assert.deepEqual(state, rest.at(-1).data);
  assert.equal(state.stop_reason, 'pagination_loop');
  assert.equal(state.discovery.pagination_loops, 1);
  assert.deepEqual(site.hits, loop);
  assert.equal((await exportRun(id(), { ...options, format: 'json' })).records, 3);
});

const lines = async path => (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
for (const ordinal of [1, 2]) {
  for (const fault of ['missing edge', 'missing count', 'wrong count', 'wrong checksum', 'different valid target']) {
    test('RF3 duplicate next P1 rollback ' + ordinal + ' ' + fault, async t => {
      const paths = ['/pages', '/pages?page=2', '/pages?page=3', '/pages?page=4'];
      const { run, site, events, file, id, options } = await setup(t, paths, ['/pages']);
      const proto = RunStore.prototype, { put } = proto;
      let edges = 0, injected = false;
      const mock = t.mock.method(proto, 'put', function (key, value) {
        if (key.startsWith(prefix)) edges++;
        if (edges === ordinal && !injected) {
          if (key.startsWith(prefix) && !fault.includes('count')) {
            injected = true;
            if (fault === 'missing edge') return;
            if (fault === 'wrong checksum') value.checksum = '0'.repeat(64);
            if (fault === 'different valid target') {
              value.target = this.db.prepare('SELECT id FROM jobs WHERE position=3').get().id;
              value.checksum = hash([key.slice(prefix.length), value.target]);
            }
          } else if (key === counter && fault.includes('count')) {
            injected = true;
            if (fault === 'missing count') return;
            value++;
          }
        }
        return put.call(this, key, value);
      });
      await assert.rejects(run(), storage);
      mock.mock.restore();
      assert.equal(injected, true);
      assert.equal(events.at(-1).type, 'attempt_result');
      assert.deepEqual(site.hits, paths.slice(0, ordinal));
      const state = await readRun(id(), options);
      assert.equal(state.counts.attempts, ordinal);
      assert.equal(state.counts.records, ordinal - 1);
      assert.equal(state.discovery.duplicates, ordinal - 1);
      assert.deepEqual(await lines(file('events.jsonl')), events);
      assert.equal((await lines(file('records.jsonl'))).length, ordinal - 1);
      const db = new DatabaseSync(file('run.sqlite'), { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key GLOB 'pagination_next:*'").get().n, ordinal - 1);
        assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get(counter)?.value, ordinal === 1 ? undefined : '1');
      } finally { db.close(); }
      const rest = await Array.fromAsync(resume(id(), options));
      assert.deepEqual(site.hits, [...paths.slice(0, ordinal), ...paths.slice(ordinal - 1)]);
      assert.deepEqual(await lines(file('events.jsonl')), [...events, ...rest]);
      const end = await readRun(id(), options);
      assert.equal(end.status, 'success');
      assert.equal(end.discovery.duplicates, 2);
      assert.equal((await exportRun(id(), { ...options, format: 'json' })).records, 4);
    });
  }
}
