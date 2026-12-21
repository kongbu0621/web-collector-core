import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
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

// A validated attempt is delivered after capture but before SQLite accepts
// the page. Even a well-formed replacement index is not the one we wrote.
for (const change of ['removed', 'replaced', 'rewritten', 'directory', 'hash', 'bytes', 'name', 'omitted']) {
  test('S5.3 rejects changed evidence before page commit / ' + change,
    { skip: change === 'directory' && process.platform === 'win32' }, async t => {
    const { data_dir, run } = await setup(t, 2, 3 * bytes, ['/first']);
    const commit = RunStore.prototype.commitPage;
    let path, id;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', async function (page, ...args) {
      id = this.run_id;
      const file = page.evidence.files[0];
      path = join(data_dir, file.path);
      if (change === 'removed') await rm(path);
      if (change === 'replaced') {
        await writeFile(path + '.other', body);
        await rename(path + '.other', path);
      }
      if (change === 'rewritten') {
        await writeFile(path, 'x'.repeat(bytes));
        await utimes(path, 1, 1);
      }
      if (change === 'directory') {
        const dir = this.evidenceDirectory;
        await rename(dir, dir + '-moved');
        await symlink(dir + '-moved', dir, 'dir');
      }
      if (change === 'hash') file.sha256 = '0'.repeat(64);
      if (change === 'bytes') file.bytes++;
      if (change === 'name') file.path = file.path.replace(/[a-f0-9-]{36}\.raw$/, randomUUID() + '.raw');
      if (change === 'omitted') page.evidence = structuredClone(omitted);
      return commit.call(this, page, ...args);
    });
    const seen = [];
    await assert.rejects(async () => { for await (const event of run()) seen.push(event.type); }, { code: 'STORAGE_ERROR' });
    hook.mock.restore();
    assert.ok(path);
    assert.equal(seen.at(-1), 'attempt_result');
    assert.deepEqual(hits, ['/first']);
    const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE result IS NOT NULL').get().n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 0);
    } finally { db.close(); }
    if (change === 'directory') {
      const dir = join(data_dir, 'runs', id, 'artifacts');
      await rm(dir);
      await rename(dir + '-moved', dir);
    }
    if (change !== 'removed') assert.equal(await readFile(path, 'utf8'), change === 'rewritten' ? 'x'.repeat(bytes) : body);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    await checkRun(rest, data_dir, 1);
    assert.deepEqual(hits, ['/first', '/first']);
    assert.equal(evidence(rest)[0].files.length, 1);
  });
}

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

// Pause after one committed page. Change a different file from the current
// capture in the gap between accounting and the next page transaction.
for (const change of ['indexed growth', 'indexed replacement', 'new temp', 'orphan growth', 'temp removed']) {
  test('S5.3 inventory at page commit / ' + change, async t => {
    const blocked = change === 'temp removed';
    const { data_dir, run } = await setup(t, change === 'new temp' || blocked ? 2 : 4, 2 * bytes);
    const first = await Array.fromAsync(run()), id = first[0].run_id;
    assert.equal(first.at(-1).type, 'run_paused');
    const dir = join(data_dir, 'runs', id, 'artifacts');
    const prior = join(data_dir, evidence(first)[0].files[0].path);
    const extra = join(dir, '9000000000000-' + randomUUID() + '.raw' + (change === 'orphan growth' ? '' : '.tmp'));
    if (blocked || change === 'orphan growth') await writeFile(extra, '');
    const { commitPage } = RunStore.prototype;
    let attempted;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', async function (page, ...args) {
      attempted = page.evidence;
      if (blocked) await rm(extra);
      else if (change === 'indexed replacement') {
        await writeFile(extra, body);
        await rename(extra, prior);
      } else if (change === 'indexed growth') await writeFile(prior, body + '!');
      else await writeFile(extra, change === 'new temp' ? '' : '!');
      return commitPage.call(this, page, ...args);
    });
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    hook.mock.restore();
    if (blocked) assert.deepEqual(attempted, omitted);
    else assert.equal(await readFile(join(data_dir, attempted.files[0].path), 'utf8'), body);
    assert.equal(await readFile(prior, 'utf8'), change === 'indexed growth' ? body + '!' : body);
    if (change === 'new temp' || change === 'orphan growth')
      assert.equal(await readFile(extra, 'utf8'), change === 'new temp' ? '' : '!');
    const db = new DatabaseSync(join(data_dir, 'runs', id, 'run.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE result IS NOT NULL').get().n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 1);
    } finally { db.close(); }
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    if (blocked) assert.equal(evidence(rest)[0].files.length, 1);
    else assert.deepEqual(evidence(rest), [omitted]);
    assert.deepEqual(hits, ['/first', '/pause', '/pause', '/pause']);
    await checkRun(rest, data_dir, 2);
  });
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

for (const limit of ['files', 'bytes']) {
  test('S5.3 commit rejects a second page over the cumulative ' + limit + ' limit', async t => {
    const { data_dir, run } = await setup(t, limit === 'files' ? 1 : 2, 2 * bytes - Number(limit === 'bytes'));
    const first = await Array.fromAsync(run()), id = first[0].run_id;
    assert.equal(first.at(-1).type, 'run_paused');
    await expire(t, data_dir, id, evidence(first)[0].files[0]);
    // Simulate an incomplete inventory in the capture layer. The actual file
    // and its index agree, so only the independent transaction cap can stop it.
    // Original S5.3 only counted on-disk files.
    const hook = RunStore.prototype.committedEvidenceSizes &&
      t.mock.method(RunStore.prototype, 'committedEvidenceSizes', () => new Map());
    await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
    hook?.mock.restore();
    assert.equal((await readdir(join(data_dir, 'runs', id, 'artifacts'))).length, 1);
    assert.equal((await readRun(id, { data_dir })).counts.records, 1);
    const rest = await Array.fromAsync(resume(id, { data_dir }));
    assert.deepEqual(evidence(rest), [omitted]);
    await checkRun(rest, data_dir, 2);
  });
}
