import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, exportRun, hash, planCleanup, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const hits = [];
let base, replies;
const server = createServer((req, res) => {
  hits.push(req.url);
  req.resume();
  if (req.url.startsWith('/from')) return res.writeHead(302, { location: '/item' }).end();
  res.writeHead(replies.shift() ?? 200, { 'content-type': 'text/plain' }).end();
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

async function setup(t, fields, codes, id_field) {
  replies = [...codes];
  const data_dir = await mkdtemp(join(tmpdir(), 'head-journal-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const request = { schema_version: '4', source_id: 'fixture',
    seed_urls: codes.map((_, i) => base + (codes.length === 1 ? '/item' : '/from' + i)) };
  const config = source({ http_request: { method: 'HEAD' }, respect_robots_txt: false,
    extraction: { adapter: 'json', fields, required_fields: [Object.keys(fields)[0]], id_field },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 30000 } });
  return { request, options: { data_dir, source: config } };
}

async function sample(t, fields, codes, idField) {
  const { request, options } = await setup(t, fields, codes, idField);
  const { data_dir } = options;
  const events = await Array.fromAsync(collect(request, options));
  const id = events[0].run_id;
  const pages = events.filter(e => e.type === 'page_result');
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.deepEqual(pages.map(e => e.data.http_status), codes);
  assert.ok(pages.every(e => e.data.record_count === 1 && e.data.final_url === base + '/item'));
  assert.deepEqual(await readRun(id, { data_dir }), events.at(-1).data);
  const report = await exportRun(id, { data_dir, format: 'json' });
  assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), records);
  return { id, data_dir, pages, records };
}

// Keep the two copies of the page identical and leave every record and
// content hash intact. A second redirect may have no fresh row of its own.
for (const [label, fields, codes, index, patch] of [
  ['alias', { code: ['status'] }, [200], 0, { http_status: 201 }],
  ['whole metadata', { info: [] }, [204], 0, { http_status: 200 }],
  ['reused row', { code: ['status'] }, [200, 200], 1, { http_status: 201 }],
  ['future row', { code: ['status'] }, [200, 200, 201], 1, { http_status: 201 }],
  ['fresh row', { code: ['status'] }, [200, 201], 1, { http_status: 200 }],
  ['empty result', { code: ['status'] }, [200, 200], 1, { record_count: 0, validation: 'valid_empty' }]
]) {
  test('S5.2 HEAD rejects inconsistent page and record on replay / ' + label, async t => {
    const { id, data_dir, pages } = await sample(t, fields, codes);
    const file = join(data_dir, 'runs', id, 'run.sqlite');
    const event = pages[index];
    const data = { ...event.data, ...patch };
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(data), data.request_id).changes, 1);
      assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify({ ...event, data }), event.seq).changes, 1);
    } finally { db.close(); }
    const before = await readFile(file), requests = [...hits];
    if (patch.record_count === 0) await assert.rejects(readRun(id, { data_dir }), storage);
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), storage);
    // Terminal runs stop before replay. Summary inspection checks counts
    // without scanning the payloads used by export and cleanup.
    await assert.rejects(resume(id, { data_dir }).next(), patch.record_count === 0 ? storage : { code: 'RESUME_INCOMPATIBLE' });
    const entry = (await planCleanup({ data_dir, retain_days: 0 })).entries.find(e => e.run_id === id);
    assert.equal(entry.decision, 'protected');
    assert.equal(entry.reason, 'invalid_journal');
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(hits, requests);
  });
}

for (const stop of ['record_committed', 'page_result']) {
  test('S5.2 HEAD verifies an interrupted page before replay / ' + stop, async t => {
    const { request, options } = await setup(t, { code: ['status'] }, [200]);
    const append = RunStore.prototype.appendEvent;
    const hook = t.mock.method(RunStore.prototype, 'appendEvent', function (event, ...rest) {
      if (event.type === stop) throw new CollectorError('STORAGE_ERROR', 'storage', 'fixture interruption');
      return append.call(this, event, ...rest);
    });
    const seen = [];
    await assert.rejects(async () => { for await (const e of collect(request, options)) seen.push(e); }, storage);
    hook.mock.restore();
    assert.equal(seen.at(-1).type, stop === 'record_committed' ? 'attempt_result' : 'record_committed');
    const id = seen[0].run_id;
    const file = join(options.data_dir, 'runs', id, 'run.sqlite');
    const db = new DatabaseSync(file);
    try {
      const page = JSON.parse(db.prepare('SELECT result FROM jobs').get().result);
      assert.equal(page.http_status, 200);
      db.prepare('UPDATE jobs SET result=?').run(JSON.stringify({ ...page, http_status: 201 }));
    } finally { db.close(); }
    const before = await readFile(file);
    await assert.rejects(resume(id, options).next(), storage);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(hits, ['/item']);
  });
}

for (const fault of ['empty', 'extra', 'string', 'missing alias', 'wrong alias', 'wrong nested status']) {
  test('S5.2 HEAD rolls back inconsistent metadata before delivery / ' + fault, async t => {
    const { request, options } = await setup(t, { first: ['status'], second: ['status'], all: [] }, [200]);
    const commit = RunStore.prototype.commitPage;
    const hook = t.mock.method(RunStore.prototype, 'commitPage', function (page, rows, ...rest) {
      const row = rows[0];
      if (fault === 'empty') {
        rows.length = 0;
        page.validation = 'valid_empty';
      } else if (fault === 'extra') {
        const scope = hash(['fixture', 'HEAD', row.url]);
        rows.push({ ...row, record_key: hash([scope, 'url-position', row.url, 1]) });
      } else {
        if (fault === 'string') row.payload.first = '200';
        if (fault === 'missing alias') delete row.payload.second;
        if (fault === 'wrong alias') row.payload.second = 201;
        if (fault === 'wrong nested status') row.payload.all.status = 201;
        row.content_hash = hash(row.payload);
      }
      page.record_count = rows.length;
      return commit.call(this, page, rows, ...rest);
    });
    const seen = [];
    await assert.rejects(async () => { for await (const e of collect(request, options)) seen.push(e); }, storage);
    hook.mock.restore();
    assert.equal(seen.at(-1).type, 'attempt_result');
    const id = seen[0].run_id;
    const summary = await readRun(id, options);
    assert.equal(summary.counts.records, 0);
    const events = await Array.fromAsync(resume(id, options));
    assert.equal(events.at(-1).data.status, 'success');
    assert.equal(events.at(-1).data.counts.records, 1);
  });
}

for (const [label, fields, idField, expected] of [
  ['positional', { code: ['status'] }, undefined, 2],
  ['identified', { code: ['status'] }, 'code', 2],
  ['metadata', { response: [] }, undefined, 2],
  ['without a status projection', { status: ['content_type'] }, undefined, 1]
]) {
  test('S5.2 HEAD permits a return to an earlier response / ' + label, async t => {
    const { records } = await sample(t, fields, [200, 201, 200], idField);
    assert.equal(records.length, expected);
  });
}
