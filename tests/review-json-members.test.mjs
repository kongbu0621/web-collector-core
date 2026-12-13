import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { collect, executeCleanup, exportRun, loadAdapterRegistry, planCleanup, pruneLocal, resume, validateConfig } from '../dist/index.js';
import { extract } from '../dist/adapters/extract.js';
import { discover } from '../dist/adapters/discover.js';
import { SessionStore } from '../dist/storage/session-store.js';
import { readReceipt } from '../dist/storage/cleanup-files.js';
import { fixture, source } from './fixture.mjs';
import { adapterManifest } from './plugin-fixture.mjs';

const run = promisify(execFile);
const config = source({ respect_robots_txt: false });
const request = url => ({ schema_version: '4', source_id: 'fixture', seed_urls: [url] });
const json = validateConfig(source({
  extraction: { adapter: 'json', records_path: ['items'], fields: { id: ['id'], data: ['data'] },
    id_field: 'id', required_fields: ['id'] },
  discovery: { json_next_path: ['next'] }
}));
const page = text => ({ text, media_type: 'application/json', url: 'http://127.0.0.1/items' });
const inject = (text, fields) => text.replace('{', '{' + fields + ',');
const temp = () => mkdtemp(join(root, 'case-'));
let site, root, complete, paused;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-json-'));
  site = await fixture();
  for (const pause of [false, true]) {
    const signal = new AbortController(), events = [];
    for await (const row of collect(request(site.base + '/ok'), { data_dir: root, source: config, pause_signal: signal.signal })) {
      events.push(row);
      if (pause && row.type === 'record_committed') signal.abort();
    }
    assert.equal(events.at(-1).data.lifecycle_state, pause ? 'paused' : 'completed');
    if (pause) paused = events;
    else complete = events;
  }
});
after(async () => { await site?.close(); if (root) await rm(root, { recursive: true, force: true }); });

for (const [name, text] of [
  ['identity', '{"items":[{"id":"first","id":"second"}]}'],
  ['escaped identity', '{"items":[{"id":1,"\\u0069d":2}]}'],
  ['nested value', '{"items":[{"id":1,"data":{"a":false,"a":false}}]}'],
  ['overwritten collection', '{"items":[{"id":1}],"items":[]}'],
  ['supplementary character', '{"items":[{"id":1,"data":{"😀":1,"\\ud83d\\ude00":2}}]}'],
  ['overwritten next URL', '{"items":[],"next":"/more","next":null}'],
]) test('JSON response rejects repeated ' + name, () => {
  for (const call of [() => extract(page(text), json, complete[0].run_id), () => discover(page(text), json)])
    assert.throws(call, { code: 'PARSE_ERROR' });
});

test('escaped punctuation and same names in distinct objects survive extraction', () => {
  const data = { '"key":': 'a\\":b', ':': '::', '': [{ id: 1 }, { id: 2 }], 'é': 1, 'e\u0301': 2 };
  const input = page(JSON.stringify({ items: [{ id: 1, data }, { id: 2, data }], next: '/page:2' }, null, 2));
  const rows = extract(input, json, complete[0].run_id);
  assert.deepEqual(rows.map(row => row.payload.data), [data, data]);
  assert.equal(discover(input, json).urls[0].url, 'http://127.0.0.1/page:2');
});

for (const [name, command, option, body] of [
  ['retention', 'validate', '--source', inject(JSON.stringify(config), '"retention":{"retain_days":30,"retain_d\\u0061ys":0}')],
  ['source identity', 'validate', '--source', inject(JSON.stringify(config), '"source_id":"other"')],
  ['seeds', 'collect', '--request', inject(JSON.stringify(request('http://fixture.invalid/ok')), '"seed_urls":[]')],
  ['batch jobs', 'batch', '--jobs', '{"jobs":[],"jobs":[{"source":' + JSON.stringify(config) + ',"request":' +
    JSON.stringify(request('http://fixture.invalid/ok')) + '}]}'],
]) test('CLI refuses ambiguous ' + name + ' before any operation', async () => {
  const dir = await temp(), file = join(dir, 'input.json'), normal = join(dir, 'source.json');
  await writeFile(file, body.replace('http://fixture.invalid', site.base));
  await writeFile(normal, JSON.stringify(config));
  const args = [command, option, file];
  if (command === 'collect') args.push('--source', normal);
  if (command !== 'validate') args.push('--data-dir', join(dir, 'data'));
  const result = await run(process.execPath, ['dist/cli/index.js', ...args]).catch(e => e);
  assert.equal(result.code, 2);
  assert.equal(JSON.parse(result.stdout).error.code, 'CONFIG_INVALID');
  assert.deepEqual((await readdir(dir)).sort(), ['input.json', 'source.json']);
});

test('adapter manifest refuses repeated module selection', async () => {
  const path = await adapterManifest(await temp());
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.replace('"module":', '"module":"missing.mjs","module":'));
  await assert.rejects(loadAdapterRegistry(path), { code: 'CONFIG_INVALID' });
});

async function copyRun(rows, edit) {
  const data_dir = await temp(), id = rows[0].run_id, folder = join(data_dir, 'runs', id);
  await cp(join(root, 'runs', id), folder, { recursive: true });
  const path = join(folder, 'run.sqlite'), db = new DatabaseSync(path);
  try { edit(db); } finally { db.close(); }
  return { data_dir, id, folder, path };
}

const edits = {
  'record payload': db => db.exec('UPDATE records SET json=replace(json, \'"payload":{\', \'"payload":{"title":"other",\')'),
  'event envelope': db => db.exec('UPDATE events SET json=replace(json, \'"seq":\', \'"seq":0,"seq":\') WHERE seq=1'),
  'frozen source': db => db.exec('UPDATE meta SET value=replace(value, \'"source_id":\', \'"source_id":"other","source_id":\') WHERE key=\'config\''),
  'lifecycle': db => db.exec('UPDATE meta SET value=replace(value, \'"status":\', \'"status":"failed","status":\') WHERE key=\'lifecycle\''),
  'page status': db => db.exec('UPDATE jobs SET result=replace(result, \'"page_status":\', \'"page_status":"failed","page_status":\')'),
  'attempt result': db => db.exec('UPDATE jobs SET last_attempt=replace(last_attempt, \'"outcome":\', \'"outcome":"failed","outcome":\')'),
  'rounded count': db => db.exec('UPDATE jobs SET result=replace(result, \'"record_count":1\', \'"record_count":1.0000000000000001\')'),
};
for (const [name, edit] of Object.entries(edits)) test('export and cleanup protect an ambiguous ' + name, async () => {
  const { data_dir, id, path } = await copyRun(complete, edit);
  const before = await readFile(path), options = { data_dir, run_ids: [id], retain_days: 0 };
  await assert.rejects(exportRun(id, { data_dir, format: 'jsonl' }), { code: 'STORAGE_ERROR' });
  const plan = await planCleanup(options);
  assert.equal(plan.entries.find(entry => entry.run_id === id).reason, 'invalid_journal');
  assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  assert.deepEqual(await readFile(path), before);
});

test('resume rejects ambiguous records before output repair', async () => {
  const { data_dir, id, folder } = await copyRun(paused, edits['record payload']);
  const path = join(folder, 'records.jsonl'), before = await readFile(path), hits = site.hits.length;
  await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
  assert.deepEqual(await readFile(path), before);
  assert.equal(site.hits.length, hits);
});

test('recovery keeps one logical record and event per JSONL line', async () => {
  const { data_dir, id, folder } = await copyRun(paused, db => {
    for (const table of ['events', 'records'])
      db.exec("UPDATE " + table + " SET json=char(10)||json||char(13)||char(10)");
  });
  const suffix = await Array.fromAsync(resume(id, { data_dir }));
  assert.equal(suffix.at(-1).data.status, 'success');
  for (const [target, rows] of [['records', paused.filter(e => e.type === 'record_committed').map(e => e.data)],
    ['events', [...paused, ...suffix]]]) {
    const lines = (await readFile(join(folder, target + '.jsonl'), 'utf8')).split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, rows.length);
    assert.deepEqual(lines.map(line => JSON.parse(line)), rows);
  }
});

test('a completed cleanup receipt cannot have two states', async () => {
  const { data_dir, id } = await copyRun(complete, () => {});
  assert.equal((await executeCleanup({ data_dir, run_ids: [id], retain_days: 0 })).totals.deleted_runs, 1);
  const path = join(data_dir, 'cleanup', id, 'receipt.json');
  await writeFile(path, inject(await readFile(path, 'utf8'), '"state":"deleting"'));
  await assert.rejects(readReceipt(data_dir, id), { reason: 'invalid_cleanup_record' });
});

for (const [name, field] of [
  ['two expiry dates', '"expires_at":4102444800000,"expires_at":0'],
  ['underflowing expiry', '"expires_at":1e-999'],
]) for (const method of ['prune', 'open']) test(method + ' protects a session with ' + name, async () => {
  const data_dir = await temp(), target = { source_id: 'fixture', backend: 'impit', session_ref: 'session' };
  const src = validateConfig(source({ session_ref: target.session_ref }));
  const session = new SessionStore();
  await session.open(data_dir, src, 'impit', 'test');
  await session.save();
  await session.close();
  const path = join(data_dir, 'sessions', 'fixture', 'impit', 'session', 'state.json');
  const body = inject(await readFile(path, 'utf8'), field);
  await writeFile(path, body);
  if (method === 'prune') await assert.rejects(pruneLocal({ data_dir, target, apply: true }), { code: 'STORAGE_ERROR' });
  else {
    try { await assert.rejects(session.open(data_dir, src, 'impit', 'test'), { code: 'STORAGE_ERROR' }); }
    finally { await session.close(); }
  }
  assert.equal(await readFile(path, 'utf8'), body);
});

for (const kind of ['source', 'event', 'summary', 'nonfinite payload']) test('Python rejects ambiguous ' + kind, async () => {
  const dir = await temp(), input = join(dir, 'source.json'), cli = join(dir, 'events.mjs');
  const fake = async (sourceText, lines) => {
    await writeFile(input, sourceText);
    await writeFile(cli, 'console.log(' + JSON.stringify(lines) + ');');
    return run(process.platform === 'win32' ? 'python' : 'python3',
      ['examples/python-consumer.py', '--cli', cli, '--data-dir', dir, '--source', input]).catch(e => e);
  };
  const text = JSON.stringify(config), rows = complete.map(e => JSON.stringify(e)).join('\n');
  assert.equal(JSON.parse((await fake(text, rows)).stderr).status, 'success');
  const sourceText = kind === 'source' ? inject(text, '"source_id":"other"') : text;
  const changed = kind === 'event' ? inject(rows, '"seq":100') :
    kind === 'summary' ? rows.replace('"status":"success"', '"status":"failed","status":"success"') :
    kind === 'nonfinite payload' ? rows.replace('"payload":{', '"payload":{"extra":NaN,') : rows;
  const result = await fake(sourceText, changed);
  assert.ok(result.code > 0);
  assert.doesNotMatch(result.stderr, /"status": "success"/);
});
