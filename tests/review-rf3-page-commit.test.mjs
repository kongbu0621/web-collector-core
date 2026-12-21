import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';
import { discoveryFixture } from './discovery-fixture.mjs';

async function setup(t, paths, config, create = fixture) {
  const site = await create(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-page-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) };
  const seen = [];
  async function drain() {
    for await (const e of collect(request, { source: config, data_dir })) seen.push(e);
  }
  return { site, data_dir, seen, drain };
}

function items(max = 3) {
  const config = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, run_timeout_ms: 30000, max_attempts_per_request: max,
  } });
  config.extraction.item_selector = 'article';
  config.extraction.empty_selector = '.empty';
  return config;
}

function changePage(t, change, ordinal = 1) {
  const { commitPage } = RunStore.prototype;
  let calls = 0, receipt;
  const mock = t.mock.method(RunStore.prototype, 'commitPage', function (page, rows, batch, progress, ...rest) {
    if (++calls === ordinal) {
      receipt = progress;
      change(page, rows, batch);
    }
    return commitPage.call(this, page, rows, batch, progress, ...rest);
  });
  return () => {
    mock.mock.restore();
    assert.equal(receipt.committed, false);
    assert.equal(receipt.derived, 0);
  };
}

const lines = async (dir, name) => (await readFile(join(dir, name + '.jsonl'), 'utf8')).trim()
  .split('\n').filter(Boolean).map(JSON.parse);

async function checkRollback({ seen, data_dir, site }, previous = 0) {
  const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
  assert.equal(seen.at(-1).type, 'attempt_result');
  assert.equal(site.hits.length, previous + 1);
  assert.deepEqual(await lines(dir, 'events'), seen);
  const records = await lines(dir, 'records');
  assert.equal(records.length, previous);
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try {
    const jobs = db.prepare('SELECT status,reported,result FROM jobs ORDER BY position').all();
    assert.equal(jobs.length, previous + 1);
    assert.deepEqual({ ...jobs.at(-1) }, { status: 'pending', reported: 0, result: null });
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, previous);
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, seen.length);
  } finally { db.close(); }
  const state = await readRun(id, { data_dir });
  assert.equal(state.seq, seen.length);
  assert.equal(state.counts.pending_pages, 1);
  assert.equal(state.counts.records, previous);
  const report = await exportRun(id, { data_dir, format: 'json' });
  assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), records);

  const rest = await Array.fromAsync(resume(id, { data_dir }));
  assert.equal(rest[0].type, 'run_resumed');
  const all = [...seen, ...rest];
  assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i + 1));
  assert.deepEqual(await lines(dir, 'events'), all);
  assert.deepEqual(await readRun(id, { data_dir }), all.at(-1).data);
  const output = await exportRun(id, { data_dir, format: 'json' });
  assert.deepEqual(JSON.parse(await readFile(join(data_dir, output.path), 'utf8')), await lines(dir, 'records'));
  return rest;
}

// These changes are made before P1, so matching the P2 acknowledgement
// against its SQLite source would simply confirm the same wrong value.
const cases = [
  ['job URL', page => { page.url += '?other'; }],
  ['depth', page => { page.depth++; }],
  ['backend', page => { page.backend = 'chromium'; }],
  ['attempt count', page => { page.attempt_count++; }],
  ['HTTP status', page => { page.http_status = 404; }],
  ['validation', page => { page.validation = 'valid_empty'; }],
  ['missing row', (_, rows) => { rows.pop(); }],
  ['excess row', (_, rows) => { rows.push(rows[0]); }],
  ['record count', page => { page.record_count--; }],
  ['run ID', (_, rows) => { rows[1].run_id = randomUUID(); }],
  ['source ID', (_, rows) => { rows[1].source_id = 'another'; }],
  ['response URL', (_, rows) => { rows[1].url += '/wrong'; }],
  ['payload', (_, rows) => { rows[1].payload.title = 'wrong'; }],
  ['hash', (_, rows) => { rows[1].content_hash = rows[0].content_hash; }],
  ['position', (_, rows) => { rows.reverse(); }],
  ['duplicate key', (_, rows) => { rows[1].record_key = rows[0].record_key; }],
  ['duplicate row', (_, rows) => { rows[1] = rows[0]; }],
  ['source identity', (_, rows) => { rows[1].source_record_id = 'wrong'; }],
  ['discovery key', (_, __, batch) => { batch.final_key = 'wrong'; }],
  ['invented job', (_, __, batch) => { batch.stats.enqueued++; }],
  ['invented duplicate', (_, __, batch) => { batch.stats.duplicates++; }],
  ['failed page error', page => { page.error.message = 'other'; }],
  ['failed page backend', page => { page.error.backend = 'chromium'; }],
  ['failed page delivery', page => { page.page_status = 'cancelled'; }],
  ['failed page discovery', page => { page.discovery.duplicates++; }],
  ['failed page record count', page => { page.record_count++; }],
];

for (const [name, change] of cases) {
  test('RF3 rejects P1 mismatch in ' + name, async t => {
    const failed = name.startsWith('failed');
    const ctx = await setup(t, [failed ? '/status/404' : '/items'], items());
    const restore = changePage(t, change);
    await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR' });
    restore();
    const rest = await checkRollback(ctx);
    assert.equal(rest.at(-1).data.status, failed ? 'failed' : 'success');
    assert.equal(rest.at(-1).data.counts.records, failed ? 0 : 2);
    assert.equal(ctx.site.hits.length, failed ? 1 : 2);
  });
}

test('RF3 rolls back a discovered next job when its parent row is wrong', async t => {
  const config = source({ schema_version: '4', respect_robots_txt: false, discovery: { next_selector: '.next' } });
  const ctx = await setup(t, ['/pages'], config, discoveryFixture);
  const restore = changePage(t, (_, rows) => { rows[0].url += '/other'; });
  await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR' });
  restore();
  const rest = await checkRollback(ctx);
  assert.equal(rest.at(-1).data.counts.succeeded_pages, 3);
  assert.equal(rest.at(-1).data.discovery.enqueued, 2);
  assert.deepEqual(ctx.site.hits, ['/pages', '/pages', '/pages?page=2', '/pages?page=3']);
});

const links = { link_selectors: ['.detail'], include_path_prefixes: ['/query'] };
const pagination = { next_selector: '.next' };
const both = { ...links, ...pagination };
const candidate = (kind, path = '/query?id=extra') => (batch, base) => batch.urls.push({ kind, url: base + path });
const counters = values => batch => Object.assign(batch.stats, values);
const invalidDiscovery = [
  ['discovery disabled', undefined, candidate('link')],
  ['link disabled', pagination, candidate('link')],
  ['next disabled', links, candidate('next')],
  ['unknown kind', both, candidate('other')],
  ['outside prefix', links, candidate('link', '/items')],
  ['noncanonical URL', links, candidate('link', '/query/../query?id=2')],
  ['fragment', links, candidate('link', '/query#detail')],
  ['oversize URL', links, candidate('link', '/query?id=' + 'a'.repeat(8192))],
  ['two next jobs', both, candidate('next'), candidate('next', '/query?id=other')],
  ['same next twice', both, candidate('next'), candidate('next')],
  ['next after link', both, candidate('link'), candidate('next')],
  ['next also rejected', both, candidate('next'), counters({ invalid_urls: 1, pagination_rejected: 1 })],
  ['third URL', links, candidate('link'), candidate('link'), candidate('link')],
  ['rejections consume budget', both, candidate('link'), counters({ invalid_urls: 1, excluded_scope: 1 })],
  ['missing counter', links, batch => { delete batch.stats.invalid_urls; }],
  ['rejected without target', both, counters({ pagination_rejected: 1 })],
  ['multiple rejected next', both, counters({ pagination_rejected: 2, invalid_urls: 2 })],
  ['rejected next disabled', links, counters({ pagination_rejected: 1, excluded_scope: 1 })],
  ['unattributed rejection', pagination, counters({ invalid_urls: 1 })],
  ['premature link cap', links, candidate('link'), counters({ link_limited: 1 })],
  ['link cap without links', pagination, counters({ link_limited: 1 })],
];

for (const [name, discovery, ...changes] of invalidDiscovery) {
  test('RF3 discovery rolls back P1 for ' + name, async t => {
    const config = source({ schema_version: '4', respect_robots_txt: false, discovery,
      limits: { min_interval_ms: 0, max_links_per_page: 2 } });
    const ctx = await setup(t, ['/query?id=start'], config);
    const restore = changePage(t, (_, __, batch) => {
      for (const change of changes) change(batch, ctx.site.base);
    });
    await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR', stage: 'storage' });
    restore();
    const rest = await checkRollback(ctx);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.equal(rest.at(-1).data.counts.records, 1);
    assert.deepEqual(ctx.site.hits.map(hit => hit.url), ['/query?id=start', '/query?id=start']);
  });
}

// Keep all copies in agreement. Only the frozen limits and discovery rules
// distinguish these summaries from a valid end of the queue.
for (const [name, discovery, changes] of [
  ['no rules', undefined, { invalid_urls: 1 }],
  ['missing pagination rejection', pagination, { excluded_scope: 1 }],
  ['too many examined', links, { duplicates: 1, invalid_urls: 1 }],
  ['depth still available', links, { depth_limited: 1 }],
  ['queue still available', links, { queue_limited: 1 }],
]) {
  test('RF3 discovery rejects impossible stored counters with ' + name, async t => {
    const config = source({ schema_version: '4', respect_robots_txt: false, discovery,
      limits: { min_interval_ms: 0, max_links_per_page: 1 } });
    const ctx = await setup(t, ['/query?id=start'], config);
    await ctx.drain();
    const id = ctx.seen[0].run_id, options = { data_dir: ctx.data_dir };
    const db = new DatabaseSync(join(ctx.data_dir, 'runs', id, 'run.sqlite'));
    try {
      for (const event of ctx.seen.filter(e => ['page_result', 'run_finished'].includes(e.type))) {
        Object.assign(event.data.discovery, changes);
        if (event.type === 'run_finished' && (changes.depth_limited || changes.queue_limited)) {
          Object.assign(event.data, { status: 'partial', coverage: 'capped',
            stop_reason: changes.depth_limited ? 'max_depth' : 'max_queued_urls' });
        }
        db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq);
        if (event.type === 'page_result') db.prepare('UPDATE jobs SET result=?').run(JSON.stringify(event.data));
        else db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(event.data));
      }
    } finally { db.close(); }
    await assert.rejects(readRun(id, options), { code: 'STORAGE_ERROR' });
    await assert.rejects(exportRun(id, { ...options, format: 'json' }), { code: 'STORAGE_ERROR' });
    assert.equal(ctx.site.hits.length, 1);
  });
}

test('RF3 discovery checks the stored job kind even on a summary read', async t => {
  const config = source({ schema_version: '4', respect_robots_txt: false, discovery: pagination,
    limits: { max_pages: 1, min_interval_ms: 0 } });
  const ctx = await setup(t, ['/pages'], config, discoveryFixture);
  await ctx.drain();
  const id = ctx.seen[0].run_id, options = { data_dir: ctx.data_dir };
  assert.deepEqual(await readRun(id, options), ctx.seen.at(-1).data);
  const db = new DatabaseSync(join(ctx.data_dir, 'runs', id, 'run.sqlite'));
  try {
    // Preserve the URL, request ID and page counts, but turn next into a link.
    assert.equal(db.prepare('UPDATE jobs SET depth=1, pagination_chain=json_array(id) WHERE position=1').run().changes, 1);
  } finally { db.close(); }
  await assert.rejects(readRun(id, options), { code: 'STORAGE_ERROR' });
  await assert.rejects(exportRun(id, { ...options, format: 'json' }), { code: 'STORAGE_ERROR' });
  assert.deepEqual(ctx.site.hits, ['/pages']);
});

test('RF3 discovery counts the same target as next and link at the exact cap', async t => {
  const config = source({ schema_version: '4', respect_robots_txt: false,
    discovery: { next_selector: '.next', link_selectors: ['.next'] },
    limits: { min_interval_ms: 0, max_links_per_page: 2 } });
  const ctx = await setup(t, ['/pages'], config, discoveryFixture);
  await ctx.drain();
  const id = ctx.seen[0].run_id, options = { data_dir: ctx.data_dir };
  const state = await readRun(id, options);
  assert.deepEqual(state, ctx.seen.at(-1).data);
  assert.equal(state.status, 'success');
  assert.equal(state.discovery.enqueued, 2);
  assert.equal(state.discovery.duplicates, 2);
  assert.equal(state.discovery.link_limited, 0);
  assert.deepEqual(ctx.site.hits, ['/pages', '/pages?page=2', '/pages?page=3']);
  assert.equal((await exportRun(id, { ...options, format: 'json' })).records, 3);
});

for (const change of ['payload', 'URL', 'count']) {
  test('RF3 checks a reused record before deduplication ' + change, async t => {
    const config = source({ respect_robots_txt: false });
    config.extraction.id_field = 'title';
    const ctx = await setup(t, ['/ok?first', '/ok?second'], config);
    const restore = changePage(t, (page, rows) => {
      if (change === 'payload') rows[0].payload.title = 'changed';
      if (change === 'URL') rows[0].url += '/other';
      if (change === 'count') page.record_count = 0;
    }, 2);
    await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR' });
    restore();
    const rest = await checkRollback(ctx, 1);
    assert.equal(rest.at(-1).data.status, 'success');
    assert.equal(rest.at(-1).data.counts.records, 1);
    assert.equal(rest.at(-2).data.record_count, 1);
    assert.ok(!rest.some(e => e.type === 'record_committed'));
    assert.equal(ctx.site.hits.length, 3);
  });
}

for (const path of ['/items', '/status/404']) {
  test('RF3 settles the last available attempt after a P1 interruption ' + path, async t => {
    const ctx = await setup(t, [path], items(1));
    const restore = changePage(t, () => { throw new Error('interrupt before P1'); });
    await assert.rejects(ctx.drain(), { code: 'STORAGE_ERROR' });
    restore();
    const rest = await checkRollback(ctx);
    assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
    assert.equal(rest[1].data.error.code, path === '/items' ? 'BUDGET_EXCEEDED' : 'HTTP_ERROR');
    assert.equal(rest.at(-1).data.counts.attempts, 1);
    assert.equal(ctx.site.hits.length, 1);
  });
}

test('RF3 keeps the extracted count for reused rows and accepts an empty page', async t => {
  const config = items();
  config.extraction.id_field = 'title';
  const ctx = await setup(t, ['/items?one', '/items?two', '/empty'], config);
  await ctx.drain();
  const pages = ctx.seen.filter(e => e.type === 'page_result');
  assert.deepEqual(pages.map(e => e.data.record_count), [2, 2, 0]);
  assert.equal(pages[2].data.validation, 'valid_empty');
  assert.equal(ctx.seen.at(-1).data.status, 'success');
  assert.equal((await exportRun(ctx.seen[0].run_id, { data_dir: ctx.data_dir, format: 'json' })).records, 2);
});
