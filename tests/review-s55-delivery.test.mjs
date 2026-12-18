import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { collect, hash, readRun, resume } from '../dist/index.js';
import { source } from './fixture.mjs';

const run = promisify(execFile);
const python = process.platform === 'win32' ? 'python' : 'python3';
const rows = events => events.filter(event => event.type === 'record_committed').map(event => event.data);
const lines = stdout => stdout.split('\n').filter(Boolean).map(JSON.parse);

// Generate genuine pages with evolving content and a final return to the
// first version. A resume can omit both that first delivery and the last row.
async function sample(t, kind, pause = false) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-delivery-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const head = kind === 'HEAD', redirects = kind !== 'identified';
  const versions = [0, 1, 2, 3, 0];
  const server = createServer((req, res) => {
    req.resume();
    if (redirects && req.url !== '/item') return res.writeHead(302, { location: '/item' }).end();
    const value = versions.shift();
    if (head) return res.writeHead(200 + value, { 'content-length': '0' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'fixed', value }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const extraction = { adapter: 'json', required_fields: ['value'], fields: head ? { value: ['status'] } : { id: ['id'], value: ['value'] } };
  if (kind === 'identified') extraction.id_field = 'id';
  const config = source({ schema_version: '4', respect_robots_txt: false, extraction,
    limits: { min_interval_ms: 0, http_timeout_ms: 10000, run_timeout_ms: 60000 },
    ...(head ? { http_request: { method: 'HEAD' } } : {}) });
  const seed_urls = versions.map((_, i) => 'http://127.0.0.1:' + server.address().port + '/' + i);
  const request = { schema_version: '4', source_id: config.source_id, seed_urls };
  const controller = new AbortController();
  let events = [];
  for await (const event of collect(request, { source: config, data_dir, pause_signal: controller.signal })) {
    events.push(event);
    if (pause && event.type === 'page_result') controller.abort();
  }
  if (pause) {
    assert.equal(events.at(-1).type, 'run_paused');
    events = await Array.fromAsync(resume(events[0].run_id, { data_dir }));
    assert.equal(events[0].type, 'run_resumed');
  }
  const end = events.at(-1).data;
  assert.equal(end.status, 'success');
  assert.equal(end.counts.records, 4);
  assert.equal(rows(events).length, pause ? 3 : 4);
  assert.equal(versions.length, 0);
  assert.deepEqual(await readRun(end.run_id, { data_dir }), end);

  const cli = join(data_dir, 'deliver.mjs'), input = join(data_dir, 'input.json');
  async function replay(stream, mode, alter = text => text, configure = text => text) {
    const batch = mode === 'batch';
    const items = batch ? stream.map(event => ({ source_id: config.source_id, event })) : stream;
    const text = items.map(e => JSON.stringify(e)).join('\n') + '\n';
    // Write raw NDJSON so the JS fixture never rounds a numeric test token.
    await writeFile(cli, 'process.stdout.write(' + JSON.stringify(alter(text)) + ');');
    await writeFile(input, configure(JSON.stringify(batch ? { jobs: [{ source: config, request }] } : config)));
    const args = ['examples/python-consumer.py', '--cli', cli, '--data-dir', data_dir];
    if (pause) args.push('--run-id', end.run_id);
    if (mode !== 'id') args.push(batch ? '--jobs' : '--source', input);
    return run(python, args, { encoding: 'utf8', timeout: 15000 });
  }
  return { events, replay };
}

for (const kind of ['identified', 'positional', 'HEAD']) {
  for (const mode of ['single', 'batch', 'resume', 'id']) {
    test('S5.5 Python checks earlier versions across pages / ' + kind + ' ' + mode, async t => {
      const { events, replay } = await sample(t, kind, mode === 'resume' || mode === 'id');
      const records = rows(events);
      assert.equal(new Set(records.map(row => row.record_key)).size, 1);
      assert.deepEqual(lines((await replay(events, mode)).stdout), records);
      const copy = structuredClone(events), [first, , repeated] = rows(copy);
      repeated.payload = first.payload;
      repeated.content_hash = first.content_hash;
      if (kind === 'HEAD') copy.filter(e => e.type === 'page_result')[2].data.http_status = first.payload.value;
      await assert.rejects(replay(copy, mode), e => {
        assert.equal(e.code, 1);
        assert.match(e.stderr, /Invalid record/);
        assert.deepEqual(lines(e.stdout), records.slice(0, 2));
        return true;
      });
    });
  }
}

test('S5.5 Python validates numeric tokens before checking hashes and forwarding', async t => {
  const { events, replay } = await sample(t, 'identified');
  const stream = structuredClone(events), first = rows(stream)[0];
  const numeric = token => text => text.replace('"value":' + JSON.stringify(first.payload.value), '"value":' + token);
  for (const token of ['1e-400', '-1e-400', '0.10000000000000001', '1.00000000000000001',
    '9007199254740993.0', '9007199254740993', '5.000000000000001e-324']) {
    await t.test(token, async () => {
      first.payload.value = Number(token);
      // Python integers retain the original digits. Even a matching hash of
      // those digits cannot establish that the SDK could have emitted them.
      first.content_hash = token === '9007199254740993'
        ? createHash('sha256').update('{"id":"fixed","value":' + token + '}').digest('hex') : hash(first.payload);
      await assert.rejects(replay(stream, 'batch', numeric(token)), e =>
        e.code === 1 && e.stdout === '' && /precision/.test(e.stderr));
    });
  }
  for (const token of ['0.00e-400', '-0', '1.2500e-7', '5e-324', '9007199254740992', '1e+21', '"9007199254740993"']) {
    await t.test('accepted ' + token, async () => {
      first.payload.value = JSON.parse(token) || 0;
      first.content_hash = hash(first.payload);
      const output = await replay(stream, 'single', numeric(token));
      assert.deepEqual(lines(output.stdout), rows(stream));
    });
  }
});

for (const mode of ['single', 'batch']) {
  test('S5.5 Python rejects lossy input before launching CLI / ' + mode, async t => {
    const { events, replay } = await sample(t, 'identified');
    for (const token of ['1e-400', '0.10000000000000001', '9007199254740992', '9007199254740993.0']) {
      await assert.rejects(replay(events, mode, undefined,
        text => text.replace('"min_interval_ms":0', '"min_interval_ms":' + token)),
      e => e.code === 2 && e.stdout === '');
    }
  });
}
