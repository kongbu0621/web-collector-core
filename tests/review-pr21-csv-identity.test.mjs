import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, hash, readRun, resume } from '../dist/index.js';
import { discoverySource, jsonExtraction } from './discovery-fixture.mjs';

const source = discoverySource({ respect_robots_txt: false, extraction: jsonExtraction });
const samples = new Map();
for (const code of [0xd800, 0xd801, 0xdbff, 0xdc00, 0xdffe, 0xdfff]) {
  const unit = String.fromCharCode(code), hex = code.toString(16);
  samples.set('isolated UTF-16 unit ' + hex, [
    ['s' + unit, 's\\u' + hex], ['s\\u' + hex, 's\\u005cu' + hex],
    [unit + '😀' + unit, '\\u' + hex + '😀\\u' + hex],
  ]);
}
for (const code of [0, 1, 8, 11, 12, 14, 15, 16, 31]) {
  const hex = code.toString(16).padStart(4, '0');
  samples.set('control and literal spelling ' + hex, [
    ['c' + String.fromCharCode(code), 'c\\u' + hex], ['c\\u' + hex, 'c\\u005cu' + hex],
  ]);
}
for (const start of ['=', '+', '-', '@', '＝', '＋', '－', '＠', ' \u00a0=', '\t', '\n', '\r']) {
  samples.set('display prefix ' + JSON.stringify(start), [0, 1, 2, 5].map(n => {
    const id = "'".repeat(n) + start + 'value';
    return [id, "'" + id];
  }));
}
samples.set('reserved backslashes are escaped exactly once', [
  ['\\u005c', '\\u005cu005c'], ['\\u005cu0000', '\\u005cu005cu0000'],
  ['\\\\u0000', '\\\\u005cu0000'], ['\\\0', '\\\\u0000'],
  ['\\u0000', '\\u005cu0000'], ['\\u001f\\udfff', '\\u005cu001f\\u005cudfff'],
]);
samples.set('non-escaped characters and unrelated paths remain literal', [
  's\ufffd', 's😀', 's\u{10000}', 's\u{10ffff}', 'a,"b"\r\nc', 'A\u2028B\u2029C',
  'a\tb', 'C:\\docs\\file', '\\u0041', '\\u0009', '\\u000a', '\\u000d', '\\uD800', '\\u001F',
  '\\ud7ff', '\\ue000', '\\u005C', '\\u005', '\\u', '\\', "'normal", "a'=b", '0',
  // Keep a multibyte ID last to exercise the byte limit on the final write.
  '🏞️中文',
].map(value => [value, value]));

const ids = [...samples.values()].flat().map(([id]) => id);
const hits = [], events = [];
let data_dir, done, rows, report, bytes, first;
const run = promisify(execFile);
async function readCsv(file) {
  const code = 'import csv,json,sys;print(json.dumps(list(csv.DictReader(open(sys.argv[1],encoding="utf-8",newline="",errors="strict"),strict=True))))';
  return JSON.parse((await run('python3', ['-B', '-c', code, join(data_dir, file)])).stdout);
}
before(async () => {
  data_dir = await mkdtemp(join(tmpdir(), 'collector-csv-id-'));
  const server = createServer((req, res) => {
    hits.push(req.url);
    const items = (req.url === '/initial' ? ['initial'] : ids).map(id => ({ id, value: [id, '\\u0000', '\ud800'] }));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ items }));
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = { schema_version: '4', source_id: source.source_id,
      seed_urls: ['/initial', '/items', '/repeat'].map(p => base + p) };
    const pause = new AbortController();
    for await (const e of collect(request, { data_dir, source, pause_signal: pause.signal })) {
      events.push(e);
      if (e.type === 'record_committed') pause.abort();
    }
    const paused = events.at(-1).data;
    assert.equal(paused.lifecycle_state, 'paused');
    first = await exportRun(paused.run_id, { data_dir, format: 'csv' });
    events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir })));
    done = events.at(-1).data;
    assert.equal(done.status, 'success');
    report = await exportRun(done.run_id, { data_dir, format: 'csv' });
    bytes = await readFile(join(data_dir, report.path));
    rows = await readCsv(report.path);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
after(async () => { if (data_dir) await rm(data_dir, { recursive: true, force: true }); });

for (const [label, pairs] of samples) test('CSV source ID / ' + label, () => {
  for (const [id, display] of pairs) {
    const row = rows[1 + ids.indexOf(id)];
    assert.equal(row.source_record_id, display);
    assert.equal(JSON.parse(row.record_json).source_record_id, id);
  }
});

test('visible CSV IDs remain distinct across duplicate pages and pause/resume', async () => {
  assert.deepEqual(hits, ['/initial', '/items', '/repeat']);
  assert.equal(first.records, 1);
  assert.deepEqual((await readCsv(first.path)).map(row => row.source_record_id), ['initial']);
  assert.equal(done.counts.records, ids.length + 1);
  assert.equal(rows.length, ids.length + 1);
  for (const field of ['source_record_id', 'record_key']) assert.equal(new Set(rows.map(r => r[field])).size, rows.length);
});

test('record_json, JSON, JSONL, record keys and committed events keep original strings', async () => {
  const committed = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.deepEqual(committed.map(r => r.source_record_id), ['initial', ...ids]);
  assert.deepEqual(rows.map(r => JSON.parse(r.record_json)), committed);
  for (const r of committed) {
    assert.equal(r.record_key, hash([source.source_id, 'id', r.source_record_id]));
    assert.equal(r.content_hash, hash(r.payload));
  }
  for (const format of ['json', 'jsonl']) {
    const file = await exportRun(done.run_id, { data_dir, format });
    const text = await readFile(join(data_dir, file.path), 'utf8');
    assert.deepEqual(format === 'json' ? JSON.parse(text) : text.trimEnd().split('\n').map(JSON.parse), committed);
  }
  assert.deepEqual(await readRun(done.run_id, { data_dir }), done);
});

test('CSV metadata expansion counts toward the exact output byte budget', async () => {
  assert.equal(report.bytes, bytes.length);
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(report.csv_formula_escaped, true);
  const limited = max_bytes => exportRun(done.run_id, { data_dir, format: 'csv', max_bytes });
  const dir = join(data_dir, 'exports', done.run_id);
  const before = await readdir(dir);
  await assert.rejects(limited(bytes.length - 1), { code: 'BUDGET_EXCEEDED', stage: 'export' });
  assert.deepEqual(await readdir(dir), before);
  const repeat = await limited(bytes.length);
  assert.deepEqual(await readFile(join(data_dir, repeat.path)), bytes);
});
