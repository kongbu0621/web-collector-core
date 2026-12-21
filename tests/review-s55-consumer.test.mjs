import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectMany, hash, readRun } from '../dist/index.js';
import { source, fixture } from './fixture.mjs';

const python = process.platform === 'win32' ? 'python' : 'python3';

// Replay an actual batch locally. Each fault changes just
// one record. Only the preceding rows can reach the caller.
test('S5.5 Python checks the identity of a batch row before forwarding it', async t => {
  const data_dir = await mkdtemp(join(tmpdir(), 's55-batch-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const jobs = ['positional', 'identified', 'HEAD', 'POST', 'json'].map(source_id => {
    const endpoint = site.base + (source_id === 'HEAD' ? '/redirect' : source_id === 'json' ? '/json' : '/ok');
    const config = source({ schema_version: '4', source_id, respect_robots_txt: false });
    if (source_id !== 'positional') config.extraction.id_field = 'title';
    if (source_id === 'HEAD') {
      config.http_request = { method: 'HEAD' };
      config.extraction = { adapter: 'json', fields: { status: ['status'] }, required_fields: ['status'], id_field: 'status' };
    } else if (source_id === 'POST') {
      config.http_request = { method: 'POST', endpoint, json: { q: 'test' }, read_only: true, idempotent: true };
    } else if (source_id === 'json') {
      config.extraction = { adapter: 'json', records_path: ['items'], fields: { title: ['title'], nested: ['nested'] },
        required_fields: ['title'], id_field: 'title' };
    }
    return { source: config, request: { schema_version: '4', source_id, seed_urls: [endpoint] } };
  });
  const items = await Array.fromAsync(collectMany(jobs, { data_dir }));
  for (const { event } of items.filter(item => item.event.type === 'run_finished')) {
    assert.equal(event.data.status, 'success');
    assert.deepEqual(await readRun(event.run_id, { data_dir }), event.data);
  }
  const records = items.filter(item => item.event.type === 'record_committed').map(item => item.event.data);
  assert.equal(records.length, jobs.length);
  assert.ok(records.every(r => r.url === site.base + (r.source_id === 'json' ? '/json' : '/ok')));
  assert.deepEqual(records.filter(r => r.source_record_id === null).map(r => r.source_id), ['positional']);
  const cli = join(data_dir, 'replay.mjs'), input = join(data_dir, 'jobs.json');
  await writeFile(input, JSON.stringify({ jobs }));
  async function replay(stream) {
    await writeFile(cli, 'for (const item of ' + JSON.stringify(stream) + ') console.log(JSON.stringify(item));');
    const result = spawnSync(python, ['examples/python-consumer.py', '--cli', cli, '--jobs', input, '--data-dir', data_dir],
      { encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    return { code: result.status, rows: result.stdout.split('\n').filter(Boolean).map(JSON.parse), error: result.stderr };
  }
  const good = await replay(items);
  assert.equal(good.code, 0, good.error);
  assert.deepEqual(good.rows, records);
  function setId(row, id) {
    row.source_record_id = id;
    row.record_key = hash([row.source_id, 'id', id]);
    row.content_hash = hash(row.payload);
  }
  for (const [label, fault, target = 'identified'] of [
    ['missing version hash', r => delete r.content_hash],
    ['non-hex version hash', r => r.content_hash = 'z'.repeat(64)],
    ['version hash from a different payload', r => r.content_hash = hash({ title: 'different' })],
    ['changed payload with original hash', r => r.payload.title = 'edited', 'positional'],
    ['missing nullable identity', r => delete r.source_record_id, 'positional'],
    ['numeric identity', r => r.source_record_id = 5, 'positional'],
    ['identity on a positional adapter', r => setId(r, 'injected'), 'positional'],
    ['blank identity', r => {
      r.payload.title = ' \uFEFF\t';
      setId(r, r.payload.title);
    }],
    ['noncanonical numeric identity', r => {
      r.payload.title = 1.25e-7;
      setId(r, '1.25e-07');
    }, 'json'],
    ['missing configured ID', r => r.source_record_id = null],
    ['different ID in payload', r => {
      r.payload.title = 'another project';
      r.content_hash = hash(r.payload);
    }],
    ['non-hex key', r => r.record_key = 'x'.repeat(64), 'positional'],
    ['another stable identity', r => r.record_key = hash([r.source_id, 'id', 'other'])],
  ]) await t.test(label, async () => {
    const copy = structuredClone(items);
    const row = copy.find(x => x.source_id === target && x.event.type === 'record_committed').event.data;
    fault(row);
    const bad = await replay(copy);
    assert.equal(bad.code, 1);
    assert.match(bad.error, /Invalid record/);
    assert.deepEqual(bad.rows, records.slice(0, records.findIndex(r => r.source_id === target)));
  });
  // The same canonical payload and decimal identity are possible for
  // the JSON mapping, but cannot come from a text-only HTML extraction.
  for (const target of ['identified', 'json']) {
    const varied = structuredClone(items);
    const variedRow = varied.find(x => x.source_id === target && x.event.type === 'record_committed').event.data;
    variedRow.payload = { title: 1.25e-7, nested: { '\uE000': 1e-6, '🪐': [5e-324, -0.0000123, null, true, 'abc\ud800'] } };
    setId(variedRow, String(variedRow.payload.title));
    const decimal = await replay(varied);
    if (target === 'json') {
      assert.equal(decimal.code, 0, decimal.error);
      assert.deepEqual(decimal.rows.find(row => row.source_id === target), variedRow);
    } else {
      assert.equal(decimal.code, 1);
      assert.match(decimal.error, /Invalid record HTML/);
      assert.deepEqual(decimal.rows, records.slice(0, records.findIndex(r => r.source_id === target)));
    }
  }
  assert.equal(site.hits.length, 6);
});
