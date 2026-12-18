import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, collectMany, CollectorError, executeCleanup, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { Admission } from '../dist/core/admission.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'rf1-ending-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

// Both requests are in flight before the first 429. Release the other
// response at a specific boundary, without relying on scheduler timing.
for (const stage of ['snapshot', 'admission', 'cancel', 'snapshot failure', 'rewrite failure',
  'after commit', 'shorter peer', 'pause after last page']) {
  test('RF1 shared deadline at ' + stage, { timeout: 20000 }, async t => {
    const data_dir = await directory(t);
    const responses = new Map(), observed = Promise.withResolvers(), cancel = new AbortController();
    const pause = new AbortController(), lastPage = stage === 'pause after last page';
    let hits = 0, first, local, peer;
    const server = createServer((req, res) => {
      if (++hits > 2) return res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Unexpected</h1>');
      responses.set(req.url, res);
      if (hits !== 2) return;
      const reply = responses.get('/first');
      if (lastPage) reply.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Done</h1>');
      else reply.writeHead(429, { 'retry-after': stage === 'shorter peer' ? '180' : '0' }).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const jobs = ['first', 'second'].map(source_id => ({
      source: source({ source_id, respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: 10000 } }),
      request: { schema_version: '4', source_id, seed_urls: ['http://127.0.0.1:' + server.address().port + '/' + source_id] },
    }));
    const proto = RunStore.prototype, { snapshot, appendEvent, append } = proto;
    const { limited } = Admission.prototype;
    t.mock.method(Admission.prototype, 'limited', function (hosts, until) {
      limited.call(this, hosts, until);
      if (first) { peer = until; observed.resolve(); }
    });
    async function release(data) {
      if (first || data?.lifecycle_state !== (lastPage ? 'completed' : 'paused')) return;
      first = data.run_id;
      local = data.not_before ? Date.parse(data.not_before) : 0;
      responses.get('/second').writeHead(429, { 'retry-after': '90' }).end();
      await observed.promise;
      if (stage === 'cancel') cancel.abort();
      if (lastPage) pause.abort();
      if (stage === 'snapshot failure') throw new CollectorError('STORAGE_ERROR', 'fixture', 'Interrupted snapshot');
    }
    if (stage === 'admission') {
      t.mock.method(proto, 'appendEvent', async function (event, ...args) {
        await release(event.data);
        return appendEvent.call(this, event, ...args);
      });
    } else if (stage === 'after commit') {
      t.mock.method(proto, 'append', async function (file, event, ...args) {
        await release(event.data);
        return append.call(this, file, event, ...args);
      });
    } else {
      t.mock.method(proto, 'snapshot', async function (file, data) {
        if (stage === 'rewrite failure' && first && first === data.run_id && data.lifecycle_state === 'paused')
          throw new CollectorError('STORAGE_ERROR', 'fixture', 'Interrupted snapshot');
        await snapshot.call(this, file, data);
        await release(data);
      });
    }
    const stream = Array.fromAsync(collectMany(jobs, { data_dir, signal: cancel.signal,
      pause_signal: pause.signal, limits: { per_origin_concurrency: 2 } }));
    if (stage.endsWith('failure')) {
      await assert.rejects(stream, { code: 'STORAGE_ERROR' });
      assert.equal((await readRun(first, { data_dir })).lifecycle_state, 'running');
      t.mock.restoreAll();
    } else {
      const events = (await stream).filter(x => x.source_id === 'first').map(x => x.event);
      assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
      assert.equal(events.filter(e => ['run_paused', 'run_finished'].includes(e.type)).length, 1);
      const ending = events.at(-1).data;
      assert.equal(ending.run_id, first);
      assert.equal(ending.stop_reason, stage === 'cancel' ? 'caller_cancelled' : lastPage ? 'caller_paused' : 'rate_limited');
      assert.deepEqual(await readRun(first, { data_dir }), ending);
      assert.deepEqual(JSON.parse(await readFile(join(data_dir, 'runs', first, 'state.json'))), ending);
      assert.equal((await exportRun(first, { data_dir, format: 'json' })).run_state, ending.lifecycle_state);
    }
    assert.ok(peer > Date.now() + 30000);
    const deadline = stage === 'after commit' ? local : Math.max(local, peer);
    if (!['cancel', 'after commit'].includes(stage)) {
      const follow = await Array.fromAsync(resume(first, { data_dir }));
      assert.deepEqual(follow.map(e => e.type), ['run_paused']);
      assert.equal(Date.parse(follow[0].data.not_before), deadline);
      if (lastPage) {
        assert.equal(follow[0].data.counts.pending_pages, 0);
        assert.equal((await exportRun(first, { data_dir, format: 'json' })).coverage, 'complete');
        const repeat = await Array.fromAsync(resume(first, { data_dir }));
        assert.deepEqual(repeat.map(e => e.type), ['run_paused']);
        assert.equal(repeat[0].seq, follow[0].seq + 1);
        const replay = await consume(data_dir, repeat, 5, ['--run-id', first]);
        assert.equal(replay.status, 5, replay.stderr);
        assert.deepEqual(JSON.parse(replay.stderr), repeat[0].data);
      }
    }
    assert.equal(hits, 2);
    assert.equal(Date.parse((await readRun(first, { data_dir })).not_before), deadline);
  });
}

async function consume(data_dir, events, code, args) {
  const cli = join(data_dir, 'replay.mjs');
  await writeFile(cli, 'for (const e of ' + JSON.stringify(events) + ') console.log(JSON.stringify(e));process.exitCode=' + code);
  const result = spawnSync('python3', ['examples/python-consumer.py', '--cli', cli, ...args,
    '--data-dir', data_dir], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

async function scenario(t, kind) {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const paths = { partial: ['/ok', '/status/404'], failed: ['/status/404'], rate: ['/status/429'],
    pages: ['/ok', '/query?id=2'], attempts: ['/ok', '/query?id=2'] }[kind] ?? ['/ok'];
  const limits = { ...source().limits };
  if (kind === 'pages') limits.max_pages = 1;
  if (kind === 'attempts') limits.max_total_attempts = 1;
  const src = source({ respect_robots_txt: false, limits });
  const events = await Array.fromAsync(collect({
    schema_version: '4', source_id: src.source_id, seed_urls: paths.map(path => site.base + path),
  }, { data_dir, source: src, pause_signal: kind === 'paused' ? AbortSignal.abort() : undefined,
    signal: kind === 'cancelled' ? AbortSignal.abort() : undefined }));
  const event = events.at(-1), id = event.run_id, path = join(data_dir, 'runs', id, 'run.sqlite');
  function persist({ historical = false, elapsed = false } = {}) {
    const db = new DatabaseSync(path);
    try {
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq);
      if (!historical) db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(event.data));
      if (elapsed) db.prepare("UPDATE meta SET value=? WHERE key='elapsed_ms'").run(JSON.stringify(event.data.elapsed_ms));
    } finally { db.close(); }
  }
  return { data_dir, site, src, events, id, path, summary: event.data, persist };
}

const conflicts = [
  ['paused', 'caller_paused', { coverage: 'complete' }],
  ['paused', 'caller_paused', { stop_reason: 'rate_limited' }],
  ['rate', 'rate_limited', { coverage: 'capped' }],
  ['failed', 'page_failures', { coverage: 'capped' }],
  ['partial', 'page_failures', { stop_reason: 'queue_exhausted' }],
  ['partial', 'page_failures', { stop_reason: 'run_timeout' }],
  ['partial', 'page_failures', { stop_reason: 'INTERNAL_ERROR' }],
  ['cancelled', 'caller_cancelled', { coverage: 'capped' }],
  ['pages', 'max_pages', { coverage: 'unknown' }],
  ['attempts', 'max_total_attempts', { stop_reason: 'page_budget' }],
];
for (const [kind, reason, change] of conflicts) {
  const name = kind + ' with ' + JSON.stringify(change);
  test('RF1 matching SQLite copies still reject ' + name, async t => {
    const { data_dir, site, id, path, summary, persist } = await scenario(t, kind);
    assert.equal(summary.stop_reason, reason);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).coverage, summary.coverage);
    Object.assign(summary, change);
    persist();
    const hits = site.hits.length, bytes = await readFile(path);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    if (summary.resumable) {
      const emitted = [];
      await assert.rejects(async () => {
        for await (const e of resume(id, { data_dir })) emitted.push(e);
      }, { code: 'STORAGE_ERROR' });
      assert.deepEqual(emitted, []);
      assert.equal(site.hits.length, hits);
    } else {
      const options = { data_dir, run_ids: [id], retain_days: 0 };
      assert.equal((await planCleanup(options)).entries.find(e => e.run_id === id).reason, 'invalid_journal');
      assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
    }
    assert.deepEqual(await readFile(path), bytes);
  });

  test('RF1 Python accepts original but rejects ' + name, async t => {
    const { data_dir, src, events, summary } = await scenario(t, kind);
    const config = join(data_dir, 'source.json');
    await writeFile(config, JSON.stringify(src));
    const code = { partial: 3, failed: 4, null: 5, cancelled: 130 }[summary.status];
    const replay = () => consume(data_dir, events, code, ['--source', config]);
    const original = await replay();
    assert.equal(original.status, code, original.stderr);
    assert.deepEqual(JSON.parse(original.stderr), summary);
    Object.assign(summary, change);
    const invalid = await replay();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Inconsistent (terminal result|coverage|stop reason)/);
  });
}

test('RF1 verifies previous pauses even when a later successful ending is intact', async t => {
  const { data_dir, id, summary, persist } = await scenario(t, 'paused');
  assert.equal((await Array.fromAsync(resume(id, { data_dir }))).at(-1).data.status, 'success');
  await exportRun(id, { data_dir, format: 'json' });
  summary.coverage = 'complete';
  persist({ historical: true });
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
});

test('RF1 retains legacy successful run_timeout only at the rounded deadline', async t => {
  const { data_dir, src, id, summary, persist } = await scenario(t, 'success');
  summary.stop_reason = 'run_timeout';
  summary.elapsed_ms = src.limits.run_timeout_ms;
  persist({ elapsed: true });
  assert.equal((await exportRun(id, { data_dir, format: 'json' })).run_status, 'success');
  summary.elapsed_ms--;
  persist({ elapsed: true });
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
});
