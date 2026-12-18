import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, exportRun, readRun, resume } from '../dist/index.js';
import { hash } from '../dist/contracts/hash.js';
import { RunStore } from '../dist/storage/run-store.js';
import { discoveryFixture, discoverySource, jsonExtraction } from './discovery-fixture.mjs';

const next = { next_selector: '.next' };
const two = ['/pages', '/infinite'];
const mixed = { discovery: { ...next, link_selectors: ['.detail'] }, extraction: {
  adapter: 'html', item_selector: 'article', empty_selector: '#listing',
  fields: { title: { selector: 'h1' } }, required_fields: ['title'],
} };
const json = { extraction: jsonExtraction, discovery: { json_links_path: ['links'], json_next_path: ['next'] } };

async function paused(t, paths, extra = {}, pauseAfter = paths.length) {
  const site = await discoveryFixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-order-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: paths.map(p => site.base + p) };
  const source = discoverySource({ respect_robots_txt: false, discovery: next,
    limits: { min_interval_ms: 0, max_pages: 3, max_queued_urls: 4 }, ...extra });
  const pause = new AbortController(), events = [];
  let pages = 0;
  for await (const event of collect(request, { source, data_dir, pause_signal: pause.signal })) {
    events.push(event);
    if (event.type === 'page_result' && ++pages === pauseAfter) pause.abort();
  }
  const id = events[0].run_id, dir = join(data_dir, 'runs', id), options = { data_dir };
  const state = events.at(-1).data;
  assert.equal(state.lifecycle_state, 'paused');
  assert.equal(state.counts.succeeded_pages, pauseAfter);
  assert.deepEqual(await readRun(id, options), state);
  assert.equal((await exportRun(id, { ...options, format: 'json' })).records, state.counts.records);
  function edit(change) {
    const db = new DatabaseSync(join(dir, 'run.sqlite'));
    try {
      const jobs = db.prepare('SELECT id FROM jobs ORDER BY position').all().map(row => row.id);
      change(db, jobs, events);
    } finally { db.close(); }
  }
  return { id, dir, options, site, edit };
}

async function blocked({ id, dir, options, site }, summary = true) {
  const hits = [...site.hits];
  const outputs = () => Promise.all(['records.jsonl', 'events.jsonl', 'state.json'].map(file => readFile(join(dir, file))));
  const before = await outputs(), error = { code: 'STORAGE_ERROR' };
  if (summary) await assert.rejects(readRun(id, options), error);
  await assert.rejects(exportRun(id, { ...options, format: 'json' }), error);
  await assert.rejects(async () => {
    for await (const event of resume(id, options)) assert.fail(event.type);
  }, error);
  assert.deepEqual(site.hits, hits);
  assert.deepEqual(await outputs(), before);
}

// Preserve the IDs, page counts and total number of jobs. With max_pages=3
// only the first of the two discovered jobs is eligible on resume.
for (const [name, paths, config, sql] of [
  ['swapped children', two, {}, 'UPDATE jobs SET position=5-position WHERE position>=2'],
  ['swapped parents', two, {}, 'UPDATE jobs SET pagination_chain=json_array((SELECT id FROM jobs AS p WHERE p.position=3-jobs.position),id) WHERE position>=2'],
  ['link before next', ['/listing'], mixed, 'UPDATE jobs SET position=3-position WHERE position>=1'],
  ['link marked as rejected next', ['/json-next-rejected'], json,
    'UPDATE jobs SET depth=0,pagination_chain=json_array((SELECT id FROM jobs WHERE position=0),id) WHERE position=1'],
]) {
  test('RF3 discovery order rejects ' + name, async t => {
    const ctx = await paused(t, paths, config);
    ctx.edit(db => db.exec(sql));
    await blocked(ctx);
  });
}

test('RF3 discovery order rejects children borrowing another parent’s depth', async t => {
  const ctx = await paused(t, ['/depth', '/fanout'], {
    discovery: { link_selectors: ['.detail'] },
    limits: { min_interval_ms: 0, max_links_per_page: 2, max_queued_urls: 10, max_pages: 4 },
  }, 3);
  ctx.edit(db => {
    const depths = db.prepare('SELECT depth FROM jobs ORDER BY position').all().map(row => row.depth);
    assert.deepEqual(depths, [0, 0, 1, 1, 1, 2]);
    db.exec('UPDATE jobs SET position=8-position WHERE position IN (3,5)');
  });
  await blocked(ctx);
});

test('RF3 discovery order rejects a duplicate pointing at a future job', async t => {
  const ctx = await paused(t, ['/pages', '/pages?page=2']);
  ctx.edit((db, [parent, , target]) => {
    const put = db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)');
    put.run('pagination_next:' + parent, JSON.stringify({ target, checksum: hash([parent, target]) }));
    put.run('pagination_next_count', '1');
  });
  await blocked(ctx);
});

test('RF3 discovery order rejects an early queue cap even if the last page fills it', async t => {
  const ctx = await paused(t, two, { discovery: { ...next, link_selectors: ['.detail'] } });
  ctx.edit((db, [parent], events) => {
    const page = events.find(e => e.type === 'page_result'), pause = events.at(-1);
    for (const event of [page, pause]) {
      event.data.discovery.queue_limited++;
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq);
    }
    db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(page.data), parent);
    db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(pause.data));
  });
  await blocked(ctx);
});

test('RF3 discovery order replays an interrupted attempt against the queue at its start', async t => {
  const ctx = await paused(t, ['/pages']);
  ctx.edit((db, [, child], events) => {
    // The interrupted child has no last_attempt. Only replay can prove it
    // was started before the successful attempt that first discovered it.
    const start = structuredClone(events.find(e => e.type === 'attempt_started'));
    start.data.request_id = child;
    const resumed = { ...start, type: 'run_resumed', data: { config_hash: events[0].data.config_hash,
      epoch: randomUUID(), elapsed_ms: 0, previous_state: 'running' } };
    events.splice(1, 0, start, resumed);
    const state = events.at(-1).data;
    state.seq = events.length;
    state.counts.attempts++;
    db.exec('DELETE FROM events');
    for (const [i, event] of events.entries()) {
      event.seq = i + 1;
      db.prepare('INSERT INTO events VALUES(?,?)').run(event.seq, JSON.stringify(event));
      if (event.type === 'attempt_result')
        db.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(JSON.stringify(event), event.data.request_id);
    }
    db.prepare('UPDATE jobs SET attempts=1, backend=? WHERE id=?').run(start.data.backend, child);
    db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(state));
  });
  await blocked(ctx, false);
});

for (const reversed of [false, true]) {
  test('RF3 discovery order follows committed parents, reversed seeds=' + reversed, async t => {
    if (reversed) {
      const pending = RunStore.prototype.pending;
      t.mock.method(RunStore.prototype, 'pending', function (...args) { return pending.apply(this, args).reverse(); });
    }
    const { id, options, site } = await paused(t, two);
    assert.deepEqual(site.hits, reversed ? [...two].reverse() : two);
    const rest = await Array.fromAsync(resume(id, options));
    assert.equal(site.hits.length, 3);
    assert.equal(site.hits[2], reversed ? '/infinite?page=1' : '/pages?page=2');
    assert.deepEqual(await readRun(id, options), rest.at(-1).data);
    assert.equal((await exportRun(id, { ...options, format: 'json' })).records, 3);
  });
}
