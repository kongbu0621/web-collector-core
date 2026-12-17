import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, CollectorError, exportRun, pruneLocal, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const body = '<h1>书📙</h1>', bytes = Buffer.byteLength(body);
const hits = [];
let base;
const server = createServer((req, res) => {
  req.resume();
  const pause = req.url.startsWith('/pause') && !hits.includes(req.url);
  hits.push(req.url);
  if (pause) return res.writeHead(429, { 'retry-after': '0' }).end();
  res.writeHead(200, { 'content-type': 'text/html' }).end(body);
});
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
beforeEach(() => { hits.length = 0; });
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function setup(t, max_files, max_bytes, paths = ['/first', '/pause']) {
  const data_dir = await mkdtemp(join(tmpdir(), 's53-quota-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const config = source({ respect_robots_txt: false,
    evidence: { raw: true, max_files, max_bytes, retain_seconds: 3600 },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => base + path) };
  return { data_dir, run: () => collect(request, { data_dir, source: config }) };
}

const evidence = events => events.filter(e => e.type === 'page_result').map(e => e.data.evidence);
const omitted = { files: [], omitted: [{ kind: 'raw', reason: 'capacity' }] };

async function expire(t, data_dir, run_id, file, apply = true) {
  const clock = t.mock.method(Date, 'now', () => Date.parse(file.expires_at));
  try {
    const report = await pruneLocal({ data_dir, target: { run_id }, apply });
    assert.equal(report.expired_files, 1);
    assert.equal(report.bytes, bytes);
    assert.equal(report.removed, apply ? 1 : 0);
  } finally { clock.mock.restore(); }
}

async function checkRun(events, data_dir, count) {
  const { run_id, data } = events.at(-1);
  assert.equal(data.status, 'success');
  assert.equal(data.counts.records, count);
  assert.deepEqual(await readRun(run_id, { data_dir }), data);
  assert.equal((await exportRun(run_id, { data_dir, format: 'json' })).records, count);
}

for (const [name, maxFiles, maxBytes, remove, extra, fits] of [
  ['file limit', 1, 4 * bytes, true, '', false],
  ['byte limit', 4, 2 * bytes - 1, true, '', false],
  ['exact remaining bytes', 4, 2 * bytes, true, '', true],
  ['one slot left', 2, 4 * bytes, true, '', true],
  ['preview only', 2, 2 * bytes, false, '', true],
  ['orphan plus expired', 2, 4 * bytes, true, '.raw', false],
  ['staging plus expired', 4, 3 * bytes - 1, true, '.raw.tmp', false],
  ['orphan and exact remainder', 3, 3 * bytes, true, '.raw', true],
  ['live file and staging', 3, 3 * bytes, false, '.raw.tmp', true]
]) {
  test('S5.3 cumulative evidence quota / ' + name, async t => {
    const { data_dir, run } = await setup(t, maxFiles, maxBytes);
    const first = await Array.fromAsync(run()), { run_id } = first[0];
    assert.equal(first.at(-1).type, 'run_paused');
    const file = evidence(first)[0].files[0];
    assert.equal(file.bytes, bytes);
    const dir = join(data_dir, 'runs', run_id, 'artifacts');
    const db = join(data_dir, 'runs', run_id, 'run.sqlite');
    const before = await readFile(db);
    await expire(t, data_dir, run_id, file, remove);
    assert.deepEqual(await readFile(db), before);
    if (extra) await writeFile(join(dir, Date.parse(file.expires_at) + '-' + randomUUID() + extra), body);
    const rest = await Array.fromAsync(resume(run_id, { data_dir }));
    const [second] = evidence(rest);
    if (fits) {
      assert.equal(second.files.length, 1);
      assert.equal(await readFile(join(data_dir, second.files[0].path), 'utf8'), body);
    } else assert.deepEqual(second, omitted);
    assert.equal((await readdir(dir)).length, Number(!remove) + Number(!!extra) + Number(fits));
    assert.deepEqual(hits, ['/first', '/pause', '/pause']);
    await checkRun(rest, data_dir, 2);
  });
}

for (const limit of ['files', 'bytes']) {
  test('S5.3 cumulative evidence quota across two prunes / ' + limit, async t => {
    const { data_dir, run } = await setup(t, limit === 'files' ? 2 : 3, (limit === 'bytes' ? 2 : 3) * bytes,
      ['/first', '/pause-a', '/pause-b']);
    let events = await Array.fromAsync(run());
    const { run_id } = events[0];
    for (let i = 0; i < 2; i++) {
      assert.equal(events.at(-1).type, 'run_paused');
      await expire(t, data_dir, run_id, evidence(events)[0].files[0]);
      events = await Array.fromAsync(resume(run_id, { data_dir }));
    }
    assert.deepEqual(evidence(events), [omitted]);
    assert.deepEqual(await readdir(join(data_dir, 'runs', run_id, 'artifacts')), []);
    await checkRun(events, data_dir, 3);
  });
}

test('S5.3 cumulative evidence quota includes a committed page before delivery', async t => {
  const { data_dir, run } = await setup(t, 1, 2 * bytes, ['/first', '/second']);
  const { commitPage } = RunStore.prototype;
  let file, id;
  const cut = t.mock.method(RunStore.prototype, 'commitPage', async function (page, ...args) {
    await commitPage.call(this, page, ...args);
    file = page.evidence.files[0];
    throw new CollectorError('STORAGE_ERROR', 'storage', 'Interrupted after page commit.');
  });
  await assert.rejects(async () => { for await (const event of run()) id = event.run_id; }, { code: 'STORAGE_ERROR' });
  cut.mock.restore();
  await expire(t, data_dir, id, file);
  const rest = await Array.fromAsync(resume(id, { data_dir }));
  assert.deepEqual(evidence(rest), [{ files: [file], omitted: [] }, omitted]);
  assert.deepEqual(hits, ['/first', '/second']);
  await checkRun(rest, data_dir, 2);
});
