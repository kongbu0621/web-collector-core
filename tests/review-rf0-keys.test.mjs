import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, resume, exportRun, executeCleanup, planCleanup } from '../dist/index.js';
import { hash } from '../dist/contracts/hash.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const select = (events, type) => events.filter(e => e.type === type);

// Distinct seeds can redirect to a new version of the same document.
async function sample(t, keyed, pages, stop = 'finished') {
  let hits = 0, version = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url !== '/doc') return res.writeHead(302, { location: '/doc' }).end();
    const rows = pages[version++];
    if (keyed === 'feed') {
      const items = rows.map(([id, body]) => '<item><title>' + body + '</title>' +
        (id ? '<guid isPermaLink="false">' + id + '</guid>' : '') + '</item>').join('');
      return res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(
        '<rss version="2.0"><channel><title>Test</title><link>https://example.org/</link>' +
        '<description>Test</description>' + items + '</channel></rss>');
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(rows.map(([id, body]) =>
      '<article><h1>' + id + '</h1><p>' + body + '</p></article>').join(''));
  });
  const data_dir = await mkdtemp(join(tmpdir(), 'rf0-keys-'));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(data_dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = source({ respect_robots_txt: false });
  config.extraction.item_selector = 'article';
  config.extraction.fields.body = { selector: 'p' };
  if (keyed) config.extraction.id_field = 'title';
  if (keyed === 'feed') {
    config.schema_version = '4';
    config.extraction = { adapter: 'feed', fields: { id: 'id', title: 'title' } };
  }
  const seed_urls = pages.map((_, i) => 'http://127.0.0.1:' + server.address().port + '/' + i);
  const request = { schema_version: '4', source_id: config.source_id, seed_urls };
  const events = [], pause = new AbortController();
  const run = async () => {
    for await (const e of collect(request, { source: config, data_dir, pause_signal: pause.signal })) {
      events.push(e);
      if (stop === 'paused' && e.type === 'page_result' && version === pages.length) pause.abort();
    }
  };
  if (typeof stop === 'number') {
    const append = RunStore.prototype.appendEvent;
    let records = 0;
    t.mock.method(RunStore.prototype, 'appendEvent', function (e, ...args) {
      if (version === pages.length && (e.type === 'record_committed' || e.type === 'page_result') && records++ === stop)
        throw new Error('cut last page');
      return append.call(this, e, ...args);
    });
    await assert.rejects(run(), { code: 'STORAGE_ERROR' });
    t.mock.restoreAll();
    assert.equal(records, stop + 1);
  } else {
    await run();
    assert.equal(events.at(-1).type, 'run_' + stop);
    if (stop === 'finished') assert.equal(events.at(-1).data.status, 'success');
  }
  assert.equal(version, pages.length);
  const id = events[0].run_id, dir = join(data_dir, 'runs', id);
  const requests = hits;
  return { id, data_dir, dir, config, events, noRefetch: () => assert.equal(hits, requests) };
}

// Update both SQLite representations so simple equality and hash checks pass.
function edit({ dir, events }, change) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    const rows = db.prepare('SELECT json FROM records ORDER BY id').all().map(r => JSON.parse(r.json));
    const page = JSON.parse(db.prepare('SELECT result FROM jobs ORDER BY position DESC LIMIT 1').get().result);
    change(rows, page);
    db.exec('BEGIN');
    for (const [i, row] of rows.entries()) {
      row.content_hash = hash(row.payload);
      db.prepare('UPDATE records SET record_key=?, content_hash=?, json=? WHERE id=?')
        .run(row.record_key, row.content_hash, JSON.stringify(row), i + 1);
      const event = select(events, 'record_committed')[i];
      if (event) event.data = row;
    }
    db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(page), page.request_id);
    for (const e of events) {
      if (e.type === 'page_result' && e.data.request_id === page.request_id) e.data = page;
      db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(e), e.seq);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

async function reject({ id, data_dir, dir, events, noRefetch }) {
  const snapshot = () => Promise.all(['run.sqlite', 'events.jsonl', 'records.jsonl', 'state.json'].map(f => readFile(join(dir, f))));
  const before = await snapshot();
  if (events.at(-1).type !== 'run_finished') {
    const delivered = [];
    await assert.rejects(async () => {
      for await (const e of resume(id, { data_dir })) delivered.push(e);
    }, { code: 'STORAGE_ERROR' });
    assert.deepEqual(delivered, []);
  } else {
    const selection = { data_dir, run_ids: [id], retain_days: 0 };
    assert.equal((await planCleanup(selection)).entries.find(r => r.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
  }
  await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
  assert.ok(!(await readdir(data_dir)).includes('exports'));
  assert.deepEqual(await snapshot(), before);
  noRefetch();
}

const first = ['A', 'v1'], updated = ['A', 'v2'], other = ['B', 'v3'];
function duplicate([a, b]) {
  b.payload.title = b.source_record_id = a.source_record_id;
  b.record_key = a.record_key;
}
function inflate(rows, page) {
  assert.equal(rows.length, 2);
  assert.equal(rows[0].record_key, rows[1].record_key);
  assert.notEqual(rows[0].content_hash, rows[1].content_hash);
  assert.equal(page.record_count, 1);
  page.record_count = 2;
}

for (const stop of [0, 1, 2, 'paused', 'finished']) {
  test('RF0 same-page stable ID repeated with different content at ' + stop, async t => {
    const env = await sample(t, true, [[first, other]], stop);
    edit(env, duplicate);
    await reject(env);
  });
}

for (const keyed of [true, false]) {
  const mode = keyed ? 'stable ID' : 'position';
  for (const stop of [0, 1, 'paused', 'finished']) {
    test('RF0 two versions of one ' + mode + ' cannot fill two slots at ' + stop, async t => {
      const env = await sample(t, keyed, [[first], [updated]], stop);
      edit(env, inflate);
      await reject(env);
    });
  }

  for (const stop of [0, 1, 2]) {
    test('RF0 preserves legitimate updates and deduplication gaps by ' + mode + ' at ' + stop, async t => {
      const env = await sample(t, keyed, [[first, other], [updated, other, ['C', 'v4']]], stop);
      const { id, data_dir, events } = env;
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      const records = select([...events, ...rest], 'record_committed').map(e => e.data);
      assert.deepEqual(records.map(r => r.payload.body), ['v1', 'v3', 'v2', 'v4']);
      assert.equal(records[0].record_key, records[2].record_key);
      assert.equal(select(rest, 'record_committed').length, 2 - stop);
      assert.equal(select(rest, 'page_result')[0].data.record_count, 3);
      assert.equal(rest.at(-1).data.status, 'success');
      const report = await exportRun(id, { data_dir, format: 'json' });
      assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), records);
      env.noRefetch();
    });
  }
}

for (const fault of ['reversed', 'repeated', 'outside shorter page']) {
  test('RF0 positional keys after redirect cannot be ' + fault, async t => {
    const shorter = fault === 'outside shorter page';
    const env = await sample(t, false, [[first, other], shorter ? [updated] : [updated, ['B', 'v4']]], 'paused');
    edit(env, ([a, b, c, d]) => {
      if (fault === 'reversed') [c.record_key, d.record_key] = [b.record_key, a.record_key];
      else if (shorter) c.record_key = b.record_key;
      else d.record_key = a.record_key;
    });
    await reject(env);
  });
}

async function python({ data_dir, config, events }) {
  const cli = join(data_dir, 'stream.mjs'), input = join(data_dir, 'source.json');
  await writeFile(cli, 'for(const e of ' + JSON.stringify(events) + ') console.log(JSON.stringify(e));');
  await writeFile(input, JSON.stringify(config));
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['examples/python-consumer.py', '--cli', cli, '--source', input, '--data-dir', data_dir],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

for (const fault of ['duplicate ID', 'stable versions', 'positional versions']) {
  test('RF0 Python full stream rejects ' + fault, async t => {
    const samePage = fault === 'duplicate ID';
    const env = await sample(t, fault !== 'positional versions', samePage ? [[first, other]] : [[first], [updated]]);
    assert.equal((await python(env)).status, 0);
    edit(env, samePage ? duplicate : inflate);
    const result = await python(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid record|Invalid successful page/);
    assert.equal(result.stdout.trim().split('\n').length, samePage ? 1 : 2);
  });
}

const anonymous = [null, 'old'], added = [null, 'new'];
for (const reader of ['SQLite', 'Python']) {
  test('RF0 ' + reader + ' cannot reuse an ID on both sides of a fresh positional row', async t => {
    const env = await sample(t, 'feed', [[anonymous, first], [updated, added]]);
    assert.deepEqual(select(env.events, 'record_committed').map(e => e.data.source_record_id), [null, 'A', 'A', null]);
    if (reader === 'Python') assert.equal((await python(env)).status, 0);
    // Slot 0 must hold fresh A before slot 1. Slot 2 has no positional
    // history, so it would need a second stable ID, even with three known keys.
    edit(env, (_, page) => { page.record_count = 3; });
    if (reader === 'SQLite') return reject(env);
    const result = await python(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid successful page/);
  });
}

test('RF0 a fresh ID can follow a positional gap in a mixed feed', async t => {
  const env = await sample(t, 'feed', [[anonymous, first], [anonymous, added, updated]]);
  assert.deepEqual(select(env.events, 'record_committed').map(e => e.data.source_record_id), [null, 'A', null, 'A']);
  assert.equal((await python(env)).status, 0);
  assert.equal((await exportRun(env.id, { data_dir: env.data_dir, format: 'json' })).records, 4);
  env.noRefetch();
});

for (const method of ['HEAD', 'POST']) {
  test('RF0 Python retains request-scoped positional keys for ' + method, async t => {
    const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf0-scope-'));
    t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
    const endpoint = site.base + (method === 'HEAD' ? '/redirect' : '/ok');
    const config = source({ schema_version: '4', respect_robots_txt: false });
    if (method === 'HEAD') {
      config.http_request = { method };
      config.extraction = { adapter: 'json', fields: { status: ['status'] }, required_fields: ['status'] };
    } else config.http_request = { method, endpoint, json: { q: 'test' }, idempotent: true, read_only: true };
    const request = { schema_version: '4', source_id: config.source_id, seed_urls: [endpoint] };
    const events = await Array.fromAsync(collect(request, { source: config, data_dir }));
    assert.equal(events.at(-1).data.status, 'success');
    assert.equal((await python({ data_dir, config, events })).status, 0);
    assert.equal((await exportRun(events[0].run_id, { data_dir, format: 'json' })).records, 1);
  });
}
