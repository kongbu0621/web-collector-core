import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { collect, eventSchema, exportRun, readRun, recordSchema, summarySchema } from 'web-collector-core';
import { collectTyped } from './build/collect.mjs';

const archive = 'web-collector-core-0.1.0-s54.2.tgz';
const bytes = await readFile(archive);
assert.equal(createHash('sha256').update(bytes).digest('hex'),
  'ea1cbacbfb27a609af3b0b8b49b94db701f4b253ff10d63afdfde144e6901dd2');
const lock = JSON.parse(await readFile('package-lock.json', 'utf8')).packages['node_modules/web-collector-core'];
assert.equal(lock.resolved, 'file:' + archive);
assert.equal(lock.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'));
assert.equal(import.meta.resolve('web-collector-core'), new URL('./node_modules/web-collector-core/dist/index.js', import.meta.url).href);

const exec = promisify(execFile);
const cli = resolve('node_modules/.bin/web-collector');
const python = resolve('node_modules/web-collector-core/examples/python-consumer.py');
const run = (file, args) => exec(file, args, { timeout: 30000 });
const lines = text => text.trimEnd().split('\n').map(line => JSON.parse(line));
const source = {
  schema_version: '4', source_id: 'local', mode: 'http',
  allowed_hosts: ['127.0.0.1'], allowed_private_addresses: ['127.0.0.1'],
  extraction: {
    adapter: 'json', records_path: ['items'], fields: { id: ['id'], title: ['title'] },
    required_fields: ['id', 'title'], id_field: 'id',
  },
};

// Keep the large ID numeric on the wire. The adapter must preserve every digit.
const expected = [{ id: '9007199254740993', title: '中文条目' }, { id: 'B', title: 'Line\nbreak' }];
let requests = 0, pages = 0;
const site = createServer((req, res) => {
  requests++;
  if (req.url === '/robots.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nAllow: /\n');
  if (req.url !== '/items') return res.writeHead(404).end();
  pages++;
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end('{"items":[{"id":9007199254740993,"title":"中文条目"},{"id":"B","title":"Line\\nbreak"}]}');
});

function delivery(events) {
  const rows = events.map(event => eventSchema.parse(event));
  assert.equal(rows[0].type, 'run_started');
  assert.equal(rows.at(-1).type, 'run_finished');
  const summary = rows.at(-1).data;
  assert.equal(summary.seq, rows.length);
  assert.ok(rows.every((e, i) => e.run_id === summary.run_id && e.seq === i + 1));
  return { records: rows.filter(e => e.type === 'record_committed').map(e => e.data), summary };
}

const root = await mkdtemp(join(tmpdir(), 'v01 consumer '));
try {
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = 'http://127.0.0.1:' + site.address().port + '/items';
  const request = { schema_version: '4', source_id: source.source_id, seed_urls: [url] };
  const config = join(root, 'source.json'), input = join(root, 'request.json');
  await writeFile(config, JSON.stringify(source));
  const args = dir => ['--source', config, '--request', input, '--data-dir', dir];
  const ids = new Set();
  let identities;
  for (const [name, consume] of Object.entries({
    JS: async (job, data_dir) => delivery(await Array.fromAsync(collect(job, { source, data_dir }))),
    TS: async (job, dir) => delivery(await collectTyped(source, job, dir)),
    CLI: async (_, dir) => delivery(lines((await run(cli, ['collect', ...args(dir)])).stdout)),
    Python: async (_, dir) => {
      const { stdout, stderr } = await run('python3', ['-IB', python, ...args(dir)]);
      return { records: lines(stdout), summary: JSON.parse(stderr.trimEnd().split('\n').at(-1)) };
    },
  })) {
    const data_dir = join(root, name);
    await writeFile(input, JSON.stringify(request));
    const start = pages;
    const { records, summary } = await consume(request, data_dir);
    assert.equal(pages - start, 1);
    const { run_id } = summarySchema.parse(summary);
    assert.equal(summary.status, 'success');
    assert.equal(summary.coverage, 'complete');
    assert.equal(summary.counts.records, expected.length);
    assert.equal(summary.counts.succeeded_pages, 1);
    assert.ok(!ids.has(run_id));
    ids.add(run_id);
    assert.deepEqual(records.map(r => recordSchema.parse(r).payload), expected);
    assert.ok(records.every(r => r.run_id === run_id && r.source_id === source.source_id &&
      r.url === url && r.source_record_id === r.payload.id));
    const keys = records.map(r => [r.record_key, r.content_hash]);
    assert.equal(new Set(records.map(r => r.record_key)).size, expected.length);
    identities ??= keys;
    assert.deepEqual(keys, identities);
    assert.deepEqual(await readRun(run_id, { data_dir }), summary);
    const report = await exportRun(run_id, { data_dir, format: 'jsonl' });
    const output = await readFile(join(data_dir, report.path));
    assert.equal(createHash('sha256').update(output).digest('hex'), report.sha256);
    assert.deepEqual(lines(output.toString('utf8')), records);

    const invalid = { ...request, source_id: 'other' };
    await writeFile(input, JSON.stringify(invalid));
    const before = requests;
    await assert.rejects(consume(invalid, data_dir), error => {
      if (name === 'JS' || name === 'TS') return error.code === 'CONFIG_INVALID';
      if (error.code !== 2) return false;
      return name === 'CLI' ? JSON.parse(error.stdout).error.code === 'CONFIG_INVALID' :
        error.stdout === '' && error.stderr.includes('CONFIG_INVALID');
    });
    assert.equal(requests, before);
    console.log(name, 'OK');
  }
  assert.equal(ids.size, 4);
} finally {
  site.closeAllConnections();
  await new Promise(resolve => site.close(resolve));
  await rm(root, { recursive: true, force: true });
}
