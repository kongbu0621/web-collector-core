import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, loadAdapterRegistry, planCleanup, readRun, resume, validateConfig } from '../dist/index.js';
import { discover } from '../dist/adapters/discover.js';
import { extract } from '../dist/adapters/extract.js';
import { discoverySource } from './discovery-fixture.mjs';
import { adapterManifest, moduleCode, pluginSource } from './plugin-fixture.mjs';

const id = '12345678-1234-4234-9234-123456789000';
const origin = 'http://127.0.0.1';
const page = data => ({ url: origin + '/items', media_type: 'application/json', text: JSON.stringify(data) });
const path = ['meta', 'length'];
const extraction = {
  adapter: 'json', records_path: ['items'], fields: { title: ['title'], value: path }, required_fields: ['title']
};
const cursor = { json_cursor: { path, parameter: 'cursor' } };
const cfg = (rule = {}, discovery) => validateConfig(discoverySource({
  extraction: { ...extraction, ...rule }, discovery, limits: { max_links_per_page: 1, min_interval_ms: 0 }
}));
const row = meta => page({ items: [{ title: 'A', meta }] });

for (const [label, meta] of [['empty array', []], ['nonempty array', ['x']], ['nested arrays', [[], [{ length: 4 }]]]]) {
  test('JSON optional member stays missing on ' + label, () => {
    const [record] = extract(row(meta), cfg(), id);
    assert.deepEqual(record.payload, { title: 'A', value: null });
    assert.equal(record.content_hash, extract(row({}), cfg(), id)[0].content_hash);
  });
  for (const [role, rule] of [['required field', { required_fields: ['value'] }], ['identity', { id_field: 'value' }]])
    test('JSON ' + role + ' cannot come from the length of an ' + label, () => {
      assert.throws(() => extract(row(meta), cfg(rule), id), { code: 'CONTENT_INVALID', stage: 'validation' });
    });
  for (const [name, rule] of [['cursor', cursor], ['next URL', { json_next_path: path }]])
    test('JSON missing ' + name + ' on ' + label + ' leaves the link slot available', () => {
      const config = cfg({}, { ...rule, json_links_path: ['links'] });
      const batch = discover(page({ meta, links: ['/item'] }), config);
      assert.deepEqual(batch, discover(page({ links: ['/item'] }), config));
      assert.deepEqual(batch.urls, [{ kind: 'link', url: origin + '/item' }]);
      assert.equal(batch.stats.link_limited, 0);
    });
}

for (const [name, meta, lookup, expected] of [
  ['empty key', { '': 0 }, [''], 0],
  ['own length', { length: 0 }, ['length'], 0],
  ['shadowed enumerability method', { propertyIsEnumerable: false, length: 7 }, ['length'], 7],
  ['object named like an index', { '01': 'key' }, ['01'], 'key'],
  ['array index zero', [false], ['0'], false],
  ['last array element', ['a', 0], ['1'], 0],
  ['leading zero on array index', ['a', 'b'], ['01'], null],
  ['array member behind index', [{ length: 'ok' }], ['0', 'length'], 'ok'],
  ['array behind index', [[1, 2]], ['0', 'length'], null],
  ['array behind object', { length: [1] }, ['length', 'length'], null],
  ['inherited name', [1], ['constructor'], null],
  ['own constructor name', { constructor: 'field' }, ['constructor'], 'field'],
  ['whole array', [1, { length: 0 }], [], [1, { length: 0 }]]
]) test('JSON path preserves ' + name, () => {
  const config = cfg({ fields: { title: ['title'], value: ['meta', ...lookup] } });
  assert.deepEqual(extract(row(meta), config, id)[0].payload.value, expected);
});

test('a genuine length member can still select the record list and nested array index', () => {
  const config = cfg({ records_path: ['0', 'length'], id_field: 'value' });
  const [record] = extract(page([{ length: [{ title: 'A', meta: { length: 0 } }] }]), config, id);
  assert.equal(record.source_record_id, '0');
  assert.equal(record.payload.value, 0);
});
test('a missing record list is a validation error', () => {
  assert.throws(() => extract(page({ meta: [] }), cfg({ records_path: path }), id),
    { code: 'CONTENT_INVALID', stage: 'validation' });
});
test('a configured links list still requires an array', () => {
  const rule = cfg({}, { json_links_path: path });
  assert.throws(() => discover(page({ meta: [] }), rule), { code: 'CONTENT_INVALID', stage: 'discovery' });
  assert.deepEqual(discover(page({ meta: { length: ['/p'] } }), rule).urls, [{ kind: 'link', url: origin + '/p' }]);
});
test('a real length field still enforces the JSON next URL type', () => {
  const rule = cfg({}, { json_next_path: path });
  assert.throws(() => discover(page({ meta: { length: 0 } }), rule), { code: 'CONTENT_INVALID' });
  assert.deepEqual(discover(page({ meta: { length: './p' } }), rule).urls, [{ kind: 'next', url: origin + '/p' }]);
});
test('an explicit cursor of zero consumes a link slot', () => {
  const result = discover(page({ meta: { length: 0 }, links: ['/item'] }), cfg({}, { ...cursor, json_links_path: ['links'] }));
  assert.deepEqual(result.urls, [{ kind: 'next', url: origin + '/items?cursor=0' }]);
  assert.equal(result.stats.link_limited, 1);
});

async function site(t, reply) {
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-json-path-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply(req.url)));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = { schema_version: '4', source_id: 'discovery', seed_urls: [origin + ':' + server.address().port + '/items'] };
  return { hits, data_dir, request };
}

async function verify(events, data_dir) {
  const summary = events.at(-1).data, runId = summary.run_id;
  assert.deepEqual(await readRun(runId, { data_dir }), summary);
  const report = await exportRun(runId, { data_dir, format: 'json' });
  const records = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
  assert.deepEqual(records, events.filter(e => e.type === 'record_committed').map(e => e.data));
  const plan = await planCleanup({ data_dir, run_ids: [runId], retain_days: 0 });
  assert.equal(plan.entries.find(e => e.run_id === runId).decision, 'candidate');
  return records;
}

for (const adapter of ['json', 'plugin']) for (const identity of [false, true])
  test(adapter + ' commits only real length values / ' + (identity ? 'identity' : 'optional'), async t => {
    const { hits, data_dir, request } = await site(t, () => ({
      items: [{ title: 'A', meta: { length: 9 } }, { title: 'B', meta: ['unrelated'] }]
    }));
    const rule = identity ? { ...extraction, id_field: 'value' } : extraction;
    const options = { data_dir, source: discoverySource({ respect_robots_txt: false, extraction: rule }) };
    if (adapter === 'plugin') {
      const code = moduleCode('return {api_version:"1",validation:"valid",records:context.extract(' + JSON.stringify(rule) + ')};');
      options.source = pluginSource({ respect_robots_txt: false });
      options.adapter_registry = await loadAdapterRegistry(await adapterManifest(join(data_dir, 'adapter'), { code }));
    }
    const events = await Array.fromAsync(collect(request, options));
    assert.deepEqual(hits, ['/items']);
    const end = events.at(-1).data;
    assert.equal(end.status, identity ? 'failed' : 'success');
    if (identity) assert.equal(end.errors.CONTENT_INVALID, 1);
    const records = await verify(events, data_dir);
    assert.deepEqual(records.map(r => r.payload.value), identity ? [] : [9, null]);
  });

for (const [label, discovery, length, target] of [
  ['cursor', cursor, 0, '/items?cursor=0'], ['next URL', { json_next_path: path }, '/page2', '/page2']
]) test('resume follows the real ' + label + ' then ends on array metadata', async t => {
  const { hits, data_dir, request } = await site(t, url => ({
    items: [{ title: url, meta: url === '/items' ? { length: 0 } : ['x'] }],
    meta: url === '/items' ? { length } : [], links: url === target ? ['/detail'] : []
  }));
  const source = discoverySource({ extraction, respect_robots_txt: false, limits: { min_interval_ms: 0, max_links_per_page: 1 },
    discovery: { ...discovery, json_links_path: ['links'] } });
  const events = [], pause = new AbortController();
  for await (const event of collect(request, { data_dir, source, pause_signal: pause.signal })) {
    events.push(event);
    if (event.type === 'page_result') pause.abort();
  }
  const paused = events.at(-1).data;
  assert.equal(paused.lifecycle_state, 'paused');
  assert.equal(paused.counts.pending_pages, 1);
  events.push(...await Array.fromAsync(resume(paused.run_id, { data_dir })));
  const end = events.at(-1).data;
  assert.equal(end.status, 'success');
  assert.deepEqual(hits, ['/items', target, '/detail']);
  assert.deepEqual(events.filter(e => e.type === 'page_result').map(e => e.data.depth), [0, 0, 1]);
  assert.equal(end.discovery.enqueued, 2);
  assert.equal(end.discovery.pagination_loops, 0);
  assert.equal(end.discovery.link_limited, 0);
  const records = await verify(events, data_dir);
  assert.deepEqual(records.map(r => r.payload.value), [0, null, null]);
});
