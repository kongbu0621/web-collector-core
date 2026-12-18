import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
const server = createServer((req, res) => {
  hits.push([req.method, req.url]);
  req.resume();
  if (req.url.startsWith('/go/')) return res.writeHead(302, { location: req.url.slice(3) }).end();
  if (req.url === '/long') return res.writeHead(307, { location: '/go/first' }).end();
  res.writeHead(req.url === '/missing' ? 404 : 200, { 'content-type': 'application/json' }).end('{"status":200}');
});
let base, root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 's52-pauses-'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

async function pauseAfterPage(start) {
  const stop = new AbortController();
  let last;
  for await (const event of start(stop.signal)) {
    last = event;
    if (event.type === 'page_result') stop.abort();
  }
  assert.equal(last.type, 'run_paused');
  return last;
}

async function setup(method, paths) {
  const data_dir = await mkdtemp(join(root, 'source-'));
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(p => base + p) };
  const config = source({
    respect_robots_txt: false,
    ...(method === 'implicit' ? {} : { http_request: { method } }),
    extraction: { adapter: 'json', fields: { status: ['status'] }, required_fields: ['status'] },
    limits: { max_redirects: 2, min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 }
  });
  return { data_dir, run: pause_signal => collect(request, { source: config, data_dir, pause_signal }) };
}

async function start(method, paths) {
  const { data_dir, run } = await setup(method, paths);
  const first = await pauseAfterPage(run);
  return { data_dir, first, id: first.run_id };
}

function changeCount(file, pause, count) {
  const copy = structuredClone(pause);
  copy.data.counts.network_requests = count;
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(copy), pause.seq).changes, 1);
  } finally { db.close(); }
}

async function history(method) {
  const { data_dir, first, id } = await start(method, ['/go/first', '/go/missing', '/last']);
  assert.equal(first.data.counts.network_requests, 2);
  const second = await pauseAfterPage(pause_signal => resume(id, { data_dir, pause_signal }));
  assert.equal(second.data.counts.network_requests, 4);
  assert.equal(second.data.counts.failed_pages, 1);
  const copy = await mkdtemp(join(root, 'completed-'));
  await cp(join(data_dir, 'runs'), join(copy, 'runs'), { recursive: true });
  const last = (await Array.fromAsync(resume(id, { data_dir: copy }))).at(-1);
  assert.equal(last.type, 'run_finished');
  return { paused: { data_dir, first, id, state: second.data }, completed: { data_dir: copy, first, id, state: last.data } };
}

// The first two pages each require two requests. Keep the latest count,
// page events, jobs, and records intact. Only the earlier pause changes.
for (const method of ['implicit', 'GET', 'HEAD']) {
  let run;
  for (const terminal of [false, true]) {
    const label = method + (terminal ? ' completed' : ' paused');
    const sample = async () => {
      if (!run) run = await history(method);
      return terminal ? run.completed : run.paused;
    };
    test('S5.2 HTTP pause accepts ' + label, async () => {
      const { id, data_dir, state } = await sample();
      assert.deepEqual(await readRun(id, { data_dir }), state);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, terminal ? 2 : 1);
      assert.deepEqual((await RunStore.retentionInfo(id, data_dir)).state, state);
    });
    for (const count of [1, 3]) {
      test('S5.2 HTTP pause rejects ' + label + ' with first count ' + count, async () => {
        const { id, data_dir, state, first } = await sample();
        const copy = await mkdtemp(join(root, 'copy-'));
        await cp(join(data_dir, 'runs'), join(copy, 'runs'), { recursive: true });
        const file = join(copy, 'runs', id, 'run.sqlite');
        changeCount(file, first, count);
        const snapshot = await readFile(file), sent = hits.length;
        // A short read checks the current summary. History is checked on replay.
        assert.deepEqual(await readRun(id, { data_dir: copy }), state);
        await assert.rejects(exportRun(id, { data_dir: copy, format: 'json' }), storage);
        if (terminal) {
          await assert.rejects(RunStore.retentionInfo(id, copy), storage);
          const entry = (await planCleanup({ data_dir: copy, retain_days: 0 })).entries.find(e => e.run_id === id);
          assert.equal(entry.decision, 'protected');
          assert.equal(entry.reason, 'invalid_journal');
        } else {
          await assert.rejects(resume(id, { data_dir: copy }).next(), storage);
        }
        assert.deepEqual(await readFile(file), snapshot);
        assert.equal(hits.length, sent);
      });
    }
  }
}

for (const method of ['HEAD', 'GET']) {
  test('S5.2 HTTP checks the preceding pause at run_resumed / ' + method, async t => {
    const { data_dir, first, id } = await start(method, ['/go/first', '/last']);
    const append = RunStore.prototype.appendEvent;
    const hook = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
      await append.call(this, event, ...args);
      if (event.type === 'run_resumed') throw new Error('interrupted after resume');
    });
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), storage);
    hook.mock.restore();
    assert.equal((await readRun(id, { data_dir })).counts.network_requests, 2);
    const file = join(data_dir, 'runs', id, 'run.sqlite');
    changeCount(file, first, 1);
    const snapshot = await readFile(file), sent = hits.length;
    await assert.rejects(readRun(id, { data_dir }), storage);
    await assert.rejects(resume(id, { data_dir }).next(), storage);
    assert.deepEqual(await readFile(file), snapshot);
    assert.equal(hits.length, sent);
  });

  for (const restart of [false, true]) {
    test('S5.2 HTTP a new attempt cannot reuse a prior extra hop / ' + method + ' restart=' + restart, async t => {
      const { data_dir, run } = await setup(method, ['/long', '/missing']);
      const first = restart ? await pauseAfterPage(run) : null;
      if (first) assert.equal(first.data.counts.network_requests, 3);
      const commit = RunStore.prototype.commitPage;
      const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, ...args) {
        if (page.url.endsWith('/missing')) page.final_url = base + '/other';
        return commit.call(this, page, ...args);
      });
      const seen = [], sent = hits.length;
      await assert.rejects(async () => {
        for await (const event of first ? resume(first.run_id, { data_dir }) : run()) seen.push(event);
      }, storage);
      hook.mock.restore();
      assert.deepEqual(seen.slice(-2).map(e => e.type), ['attempt_started', 'attempt_result']);
      const id = seen[0].run_id, state = await readRun(id, { data_dir });
      assert.equal(state.counts.network_requests, 4);
      assert.equal(state.counts.pending_pages, 1);
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      assert.equal(rest.find(e => e.type === 'page_result').data.http_status, null);
      assert.equal(rest.at(-1).data.counts.network_requests, 4);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
      assert.deepEqual(hits.slice(sent).map(([, path]) => path),
        restart ? ['/missing'] : ['/long', '/go/first', '/first', '/missing']);
    });
  }
}
