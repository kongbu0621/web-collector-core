import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
  const request = { schema_version: '4', source_id: config.source_id, seed_urls: [url] };
  let events = [];
  async function start() {
    for await (const e of collect(request, { source: config, data_dir })) events.push(e);
  }
  if (interrupt) {
    const append = RunStore.prototype.appendEvent;
    const mock = t.mock.method(RunStore.prototype, 'appendEvent', function (e, ...args) {
      if (e.type === 'record_committed') throw new Error('stop before acknowledgement');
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
  assert.ok(rows(events).length);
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
    assert.deepEqual(stdout.trim().split('\n').map(JSON.parse), rows(events));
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
  return { accept, reject };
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
