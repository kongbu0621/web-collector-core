import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, executeCleanup, exportRun, planCleanup, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const root = await mkdtemp(join(tmpdir(), 'rf1-pauses-'));
const paused = join(root, 'paused'), terminal = join(root, 'terminal');
const config = source({ respect_robots_txt: false });
let site, first, last, id;
const request = paths => ({ schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => site.base + p) });

after(async () => { await site?.close(); await rm(root, { recursive: true, force: true }); });
before(async () => {
  site = await fixture();
  const stop = new AbortController();
  const input = request(['/status/404', '/ok', '/ok', '/query?id=last']);
  for await (const event of collect(input, { data_dir: paused, source: config, pause_signal: stop.signal })) {
    if (event.type === 'page_result' && event.data.page_status === 'success') stop.abort();
    first = event;
  }
  assert.equal(first.type, 'run_paused');
  id = first.run_id;
  const again = await Array.fromAsync(resume(id, { data_dir: paused, pause_signal: AbortSignal.abort() }));
  assert.deepEqual(again.map(e => e.type), ['run_resumed', 'run_paused']);
  assert.deepEqual(again.at(-1).data.counts, first.data.counts);
  await cp(paused, terminal, { recursive: true });
  last = await Array.fromAsync(resume(id, { data_dir: terminal }));
  assert.equal(last.at(-1).data.status, 'partial');
});

function replace(dir, event) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq).changes, 1);
  } finally { db.close(); }
}

test('RF1 repeated pause preserves distinct seeds and cumulative failed pages', async () => {
  assert.equal(first.data.counts.requested_pages, 4);
  assert.equal(first.data.counts.unique_pages, 3);
  assert.deepEqual(first.data.errors, { HTTP_ERROR: 1 });
  for (const [data_dir, records] of [[paused, 1], [terminal, 2]]) {
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, records);
  }
});

test('RF1 a future matching page cannot justify a pause before its attempt', async () => {
  const data_dir = await mkdtemp(join(root, 'future-'));
  await cp(terminal, data_dir, { recursive: true });
  const dir = join(data_dir, 'runs', id);
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const pause = events.findLast(e => e.type === 'run_paused');
  const { counts } = last.at(-1).data;
  pause.data.counts.succeeded_pages = counts.succeeded_pages;
  pause.data.counts.pending_pages = counts.pending_pages;
  pause.data.counts.records = counts.records;
  replace(dir, pause);
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
});

const changes = {
  'earlier attempt count': d => d.counts.attempts--,
  'future record': d => d.counts.records++,
  'collapsed requested seeds': d => d.counts.requested_pages--,
  'future success': d => { d.counts.succeeded_pages++; d.counts.pending_pages--; d.counts.records++; },
  'erased failure': d => { d.counts.failed_pages--; d.counts.pending_pages++; d.errors = {}; },
  'different page error': d => d.errors = { TLS_ERROR: 1 },
  'duplicate link': d => d.discovery.duplicates++,
  'invented queued page': d => { d.discovery.enqueued++; d.counts.unique_pages++; d.counts.pending_pages++; },
  'pending count': d => d.counts.pending_pages--,
  'output location': d => d.output.events += '.other',
};
for (const [name, change] of Object.entries(changes)) {
  test('RF1 rejects a previous pause with ' + name, async () => {
    const earlier = structuredClone(first);
    change(earlier.data);
    for (const origin of [paused, terminal]) {
      const data_dir = await mkdtemp(join(root, 'copy-'));
      await cp(origin, data_dir, { recursive: true });
      const dir = join(data_dir, 'runs', id);
      // Leave the latest event, lifecycle, jobs, and record table intact.
      replace(dir, earlier);
      const files = () => Promise.all(['run.sqlite', 'events.jsonl', 'records.jsonl', 'state.json']
        .map(file => readFile(join(dir, file))));
      const bytes = await files(), hits = site.hits.length;
      await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
      if (origin === paused) {
        const events = [];
        await assert.rejects(async () => {
          for await (const e of resume(id, { data_dir })) events.push(e);
        }, { code: 'STORAGE_ERROR' });
        assert.deepEqual(events, []);
      } else {
        const options = { data_dir, run_ids: [id], retain_days: 0 };
        assert.equal((await planCleanup(options)).entries.find(e => e.run_id === id).reason, 'invalid_journal');
        assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
      }
      assert.equal(site.hits.length, hits);
      assert.deepEqual(await files(), bytes);
    }
  });
}

// The first transaction stores an entire page. An interrupted second
// transaction can leave a pause with only part of its records acknowledged.
for (const confirmed of [0, 1, 2, 'failed']) {
  test('RF1 cooldown before page delivery with acknowledgements ' + confirmed, async t => {
    const data_dir = await mkdtemp(join(root, 'delivery-')), hits = site.hits.length;
    const failed = confirmed === 'failed', src = structuredClone(config);
    if (!failed) src.extraction.item_selector = 'article';
    const { appendEvent } = RunStore.prototype;
    let seen = 0, runId;
    t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...args) {
      if ((event.type === 'record_committed' && seen++ === confirmed) || event.type === 'page_result') {
        this.deferUntil(Date.now() + 60000);
        throw new Error('Interrupted before acknowledgement');
      }
      return appendEvent.call(this, event, ...args);
    });
    await assert.rejects(async () => {
      for await (const e of collect(request([failed ? '/status/404' : '/items']), { source: src, data_dir })) runId = e.run_id;
    }, { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    const early = [];
    for (let i = 0; i < 2; i++) {
      const events = await Array.fromAsync(resume(runId, { data_dir }));
      assert.deepEqual(events.map(e => e.type), ['run_paused']);
      early.push(events[0]);
      assert.equal(events[0].data.counts.records, failed ? 0 : 2);
      assert.deepEqual(events[0].data.errors, failed ? { HTTP_ERROR: 1 } : {});
      await exportRun(runId, { data_dir, format: 'json' });
    }
    t.mock.method(Date, 'now', () => Date.parse(early[0].data.not_before) + 1);
    const rest = await Array.fromAsync(resume(runId, { data_dir }));
    assert.equal(rest.filter(e => e.type === 'record_committed').length, failed ? 0 : 2 - confirmed);
    assert.equal(rest.filter(e => e.type === 'page_result').length, 1);
    assert.equal(rest.at(-1).data.status, failed ? 'failed' : 'success');
    assert.equal(site.hits.length, hits + 1);
    await exportRun(runId, { data_dir, format: 'json' });
    // Both early pauses agree with each other, but not with the delayed page.
    for (const event of early) {
      if (failed) event.data.errors = { TIMEOUT: 1 };
      else event.data.counts.records--;
      replace(join(data_dir, 'runs', runId), event);
    }
    await assert.rejects(exportRun(runId, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  });
}

async function replay(events, code) {
  const cli = join(root, 'replay.mjs');
  await writeFile(cli, 'for(const e of ' + JSON.stringify(events) + ')console.log(JSON.stringify(e));process.exitCode=' + code);
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['examples/python-consumer.py', '--cli', cli, '--run-id', id, '--data-dir', paused],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

test('RF1 Python retains a failed page omitted from the resume stream', async () => {
  const valid = await replay(last, 3);
  assert.equal(valid.status, 3, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stderr), last.at(-1).data);
});

test('RF1 Python allows one unseen run warning only on an immediate cooldown reply', async () => {
  const reply = structuredClone(first);
  reply.data.not_before = new Date(Date.now() + 60000).toISOString();
  reply.data.stop_reason = 'rate_limited';
  reply.data.errors.INTERNAL_ERROR = 1;
  const valid = await replay([reply], 5);
  assert.equal(valid.status, 5, valid.stderr);
  for (const errors of [{ HTTP_ERROR: 2 }, { HTTP_ERROR: 1, INTERNAL_ERROR: 1, TIMEOUT: 1 }]) {
    reply.data.errors = errors;
    assert.equal((await replay([reply], 5)).status, 1);
  }
  reply.data.counts.failed_pages = 0;
  reply.data.counts.pending_pages++;
  for (const code of ['PAUSED', 'CANCELLED', 'STORAGE_ERROR']) {
    reply.data.errors = { [code]: 1 };
    assert.equal((await replay([reply], 5)).status, 1);
  }
});

for (const [name, change] of Object.entries({
  'added error': d => d.errors.NETWORK_ERROR = 1,
  'lost error': d => d.errors = {},
  'inflated error': d => d.errors.HTTP_ERROR++,
  'extra seed': d => { d.counts.unique_pages += 2; d.counts.pending_pages += 2; },
  'no seeds': d => d.discovery.enqueued = d.counts.unique_pages,
})) {
  test('RF1 Python rejects resume with ' + name, async () => {
    const events = structuredClone(last);
    change(events.at(-1).data);
    const invalid = await replay(events, 3);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Inconsistent (seed count|error counts)/);
  });
}
