import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, hash, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { source, fixture } from './fixture.mjs';
import { feedFixture, feedSource } from './feed-fixture.mjs';

const run = promisify(execFile);
const rows = events => events.filter(e => e.type === 'record_committed').map(e => e.data);
const page = events => events.find(e => e.type === 'page_result').data;

// Feed the Python example a real stream with one changed assumption. No
// replay should contact the original source or require a second collection.
async function sample(t, config, url, interrupt = false) {
  const data_dir = await mkdtemp(join(tmpdir(), 's55-scope-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [url].flat() };
  let events = [];
  async function start() {
    for await (const e of collect(request, { source: config, data_dir })) events.push(e);
  }
  if (interrupt) {
    const append = RunStore.prototype.appendEvent;
    const mock = t.mock.method(RunStore.prototype, 'appendEvent', function (e, ...args) {
      if (e.type === (interrupt === 'page_result' ? 'page_result' : 'record_committed'))
        throw new Error('stop before acknowledgement');
      return append.call(this, e, ...args);
    });
    try { await assert.rejects(start(), { code: 'STORAGE_ERROR' }); }
    finally { mock.mock.restore(); }
    events = await Array.fromAsync(resume(events[0].run_id, { data_dir }));
    assert.ok(!events.some(e => e.type === 'attempt_started'));
  } else await start();
  const end = events.at(-1).data;
  assert.equal(end.status, 'success');
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
  if (interrupt === 'page_result') assert.equal(rows(events).length, 0);
  else assert.ok(rows(events).length);
  const input = join(data_dir, 'source.json'), cli = join(data_dir, 'replay.mjs');
  async function replay(stream, mode = 'single', expected = config) {
    const batch = mode === 'batch';
    const items = batch ? stream.map(event => ({ source_id: config.source_id, event })) : stream;
    await writeFile(input, JSON.stringify(batch ? { jobs: [{ source: expected, request }] } : expected));
    await writeFile(cli, 'for (const e of ' + JSON.stringify(items) + ') console.log(JSON.stringify(e));');
    const args = ['examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir];
    if (interrupt) args.push('--run-id', end.run_id);
    if (mode !== 'id') args.push(batch ? '--jobs' : '--source', input);
    return run(process.platform === 'win32' ? 'python' : 'python3', args, { timeout: 20000, encoding: 'utf8' });
  }
  async function accept(mode) {
    const { stdout } = await replay(events, mode);
    assert.deepEqual(stdout.split('\n').filter(Boolean).map(JSON.parse), rows(events));
  }
  async function reject(change, mode = 'single', beforeOutput = true) {
    const stream = structuredClone(events), expected = structuredClone(config);
    change(stream, expected);
    await assert.rejects(replay(stream, mode, expected), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Invalid (record|request|page)/);
      if (beforeOutput) assert.equal(error.stdout, '');
      return true;
    });
  }
  return { accept, reject, replay, events };
}

for (const interrupt of [false, true]) {
  test('S5.5 bind POST output to the configured endpoint and body / recovered=' + interrupt, async t => {
    const site = await fixture();
    t.after(() => site.close());
    const endpoint = site.base + '/ok';
    const config = source({ schema_version: '4', respect_robots_txt: false, http_request: {
      method: 'POST', endpoint, read_only: true, idempotent: true, json: { z: 1.25e-7, a: '测试', empty: null, flag: true }
    } });
    config.extraction.id_field = 'title';
    const { accept, reject } = await sample(t, config, endpoint, interrupt);
    const mode = interrupt ? 'single' : 'batch';
    await accept(mode);
    if (interrupt) await accept('id');
    await t.test('same endpoint, different body', () => reject((_, expected) => {
      expected.http_request.json.a = 'another query';
    }, mode));
    await t.test('same body, different endpoint', () => reject((_, expected) => {
      expected.http_request.endpoint += '?changed';
    }, mode));
    await t.test('consistent event IDs for another request, original record key', () => reject(events => {
      const other = hash([config.source_id, 'POST', endpoint, hash({ z: 2 })]);
      for (const e of events) {
        if (['attempt_started', 'attempt_result', 'page_result'].includes(e.type)) e.data.request_id = other;
      }
      // On recovery the request ID first appears after the row.
    }, mode, !interrupt));
    await t.test('different record and final URL', () => reject(events => {
      rows(events)[0].url = page(events).final_url = endpoint + '?moved';
    }, mode));
    await t.test('different original URL', () => reject(events => {
      page(events).url += '?replaced';
    }, mode, false));
    if (interrupt) await t.test('unrelated key before page acknowledgement', () => reject(events => {
      rows(events)[0].record_key = hash(['unrelated']);
    }));
    assert.equal(site.hits.length, 1);
  });
}

for (const method of ['GET', 'HEAD']) {
  test('S5.5 verify the original ' + method + ' request separately from its redirect', async t => {
    const site = await fixture();
    t.after(() => site.close());
    const config = source({ schema_version: '4', respect_robots_txt: false, http_request: { method } });
    if (method === 'HEAD') config.extraction = { adapter: 'json', fields: { code: ['status'] }, required_fields: ['code'], id_field: 'code' };
    else config.extraction.id_field = 'title';
    const { accept, reject } = await sample(t, config, site.base + '/redirect');
    await accept('single');
    await reject(events => { page(events).url = page(events).final_url; }, 'single', false);
    assert.equal(site.hits.length, 2);
  });
}

test('S5.5 validate required fields even when the payload hash was recomputed', async t => {
  const site = await fixture();
  t.after(() => site.close());
  const { accept, reject } = await sample(t, source({ respect_robots_txt: false }), site.base + '/ok');
  await accept('batch');
  for (const invalid of [null, undefined, ' \uFEFF\t']) await t.test(String(invalid).trim() || 'blank', () => reject(events => {
    const row = rows(events)[0];
    if (invalid === undefined) delete row.payload.title;
    else row.payload.title = invalid;
    row.content_hash = hash(row.payload);
  }, 'batch'));
});

test('S5.5 check every projected feed ID unless an explicit ID field takes precedence', async t => {
  const site = await feedFixture();
  t.after(() => site.close());
  for (const extraction of [{ adapter: 'feed' }, { adapter: 'feed', fields: { first: 'id', copy: 'id', name: 'title' } },
    { adapter: 'feed', fields: { item: 'id', name: 'title' }, id_field: 'name' }, { adapter: 'feed', fields: { name: 'title' } }]) {
    const { accept, reject } = await sample(t, feedSource({ extraction, respect_robots_txt: false }), site.base + '/rss');
    await accept('single');
    if (!extraction.id_field) for (const [key, field] of Object.entries(extraction.fields ?? { id: 'id' })) {
      if (field === 'id') await t.test(key, () => reject(events => {
        const row = rows(events)[0];
        row.payload[key] = 'different';
        row.content_hash = hash(row.payload);
      }));
    }
  }
  const { accept } = await sample(t, feedSource({ respect_robots_txt: false }), site.base + '/no-id');
  await accept('single');
});

async function headSample(t, fields, statuses, id_field, interrupt = false, targets = []) {
  const replies = [...statuses];
  const server = createServer((req, res) => {
    req.resume();
    if (req.url.startsWith('/from')) {
      const index = Number(req.url.slice('/from'.length));
      return res.writeHead(302, { location: targets[index] ?? '/item' }).end();
    }
    res.writeHead(replies.shift(), { 'content-type': 'text/plain', 'content-length': '0' }).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const config = source({ schema_version: '4', respect_robots_txt: false, http_request: { method: 'HEAD' },
    limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 60000 },
    extraction: { adapter: 'json', fields, required_fields: [Object.keys(fields)[0]], id_field } });
  const urls = statuses.map((_, i) => 'http://127.0.0.1:' + server.address().port + '/from' + i);
  const result = await sample(t, config, urls, interrupt);
  assert.deepEqual(replies, []);
  assert.deepEqual(result.events.filter(e => e.type === 'page_result').map(e => e.data.http_status), statuses);
  return result;
}

test('S5.5 HEAD fields must describe one response even with a matching hash', async t => {
  const fields = { info: [], code: ['status'], status: ['content_type'], size: ['content_length'],
    length: ['content_length'], date: ['last_modified'], absent: ['unknown'], deep: ['content_type', '0'] };
  const { accept, reject } = await headSample(t, fields, [200]);
  await accept('batch');
  for (const [label, change] of [
    ['status disagrees with whole object', p => p.code = 201],
    ['header disagrees with whole object', p => p.status = 'text/html'],
    ['missing optional mapping', p => delete p.date],
    ['extra field', p => p.other = 'unused'],
    ['missing metadata member', p => delete p.info.last_modified],
    ['extra metadata member', p => p.info.extra = null],
    ['invalid aggregate', p => p.info = []],
    ['non-string header', p => p.info.content_length = p.size = p.length = 0],
    ['non-integral status', p => p.info.status = p.code = 200.5],
    ['non-success status', p => p.info.status = p.code = 404],
    ['different aliases', p => p.length = '1'],
    ['unknown path has a value', p => p.absent = 'value'],
    ['path below scalar has a value', p => p.deep = 't'],
  ]) await t.test(label, () => reject(events => {
    const row = rows(events)[0];
    change(row.payload);
    row.content_hash = hash(row.payload);
  }, 'batch'));
});

test('S5.5 HEAD page status, deduplication and count follow response order', async t => {
  const { accept, reject, events } = await headSample(t, { result: ['status'] }, [200, 200, 201, 200], 'result');
  assert.deepEqual(rows(events).map(r => r.payload.result), [200, 201]);
  await accept('single');
  await accept('batch');
  for (const [label, index, patch] of [
    ['fresh row', 0, { http_status: 201 }],
    ['future status cannot justify an omitted row', 1, { http_status: 201 }],
    ['earlier status cannot replace a fresh row', 2, { http_status: 200 }],
    ['unknown status after deduplication', 3, { http_status: 204 }],
    ['empty successful page', 3, { record_count: 0, validation: 'valid_empty' }],
    ['two records for one response', 3, { record_count: 2 }],
  ]) await t.test(label, () => reject(stream => {
    Object.assign(stream.filter(e => e.type === 'page_result')[index].data, patch);
  }, 'single', false));
});

test('S5.5 HEAD mapped header named status does not project HTTP status', async t => {
  const { accept, events } = await headSample(t, { status: ['content_type'] }, [200, 201, 200]);
  assert.equal(rows(events).length, 1);
  await accept('batch');
});

test('S5.5 HEAD a status seen at another final URL cannot justify a missing row', async t => {
  const { accept, reject, events } = await headSample(t, { code: ['status'] }, [200, 201, 200],
    undefined, false, ['/a', '/b', '/a']);
  assert.equal(rows(events).length, 2);
  await accept('single');
  await reject(stream => {
    stream.filter(e => e.type === 'page_result')[2].data.http_status = 201;
  }, 'single', false);
});

test('S5.5 HEAD reject a second fresh row before forwarding it', async t => {
  const { replay, events } = await headSample(t, { code: ['status'] }, [200], 'code');
  const copy = structuredClone(events);
  const index = copy.findIndex(e => e.type === 'record_committed');
  const extra = structuredClone(copy[index]);
  const r = extra.data;
  r.payload.code = 201;
  r.source_record_id = '201';
  r.record_key = hash([hash([r.source_id, 'HEAD', r.url]), 'id', '201']);
  r.content_hash = hash(r.payload);
  copy.splice(index + 1, 0, extra);
  copy.forEach((e, i) => { e.seq = i + 1; });
  page(copy).record_count = 2;
  copy.at(-1).data.seq = copy.length;
  copy.at(-1).data.counts.records = 2;
  await assert.rejects(replay(copy), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Invalid record count for HEAD/);
    assert.deepEqual(error.stdout.trim().split('\n').map(JSON.parse), rows(events));
    return true;
  });
});

for (const interrupt of ['record_committed', 'page_result']) {
  test('S5.5 HEAD recovery checks visible metadata only / ' + interrupt, async t => {
    const { accept, reject } = await headSample(t, { whole: [] }, [200], undefined, interrupt);
    await accept('single');
    await accept('id');
    if (interrupt === 'record_committed')
      await reject(events => { page(events).http_status = 201; }, 'single', false);
  });
}
