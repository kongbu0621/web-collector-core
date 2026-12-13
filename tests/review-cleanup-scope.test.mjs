import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, executeCleanup, exportRun, planCleanup, pruneLocal, readRun, resume } from '../dist/index.js';
import { inventory } from '../dist/storage/cleanup-files.js';
import { fixture, source } from './fixture.mjs';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'collector-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function run(t, config = {}) {
  const data_dir = await directory(t), site = await fixture();
  t.after(() => site.close());
  const events = await Array.fromAsync(collect(
    { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] },
    { data_dir, source: source({ respect_robots_txt: false, ...config }) }
  ));
  assert.equal(events.at(-1).data.status, 'success');
  const id = events[0].run_id, path = join(data_dir, 'runs', id);
  const [epoch] = await readdir(join(path, 'crawlee'));
  const options = { data_dir, run_ids: [id], retain_days: 0 };
  const entry = async () => (await planCleanup(options)).entries.find(e => e.run_id === id);
  assert.equal((await entry()).decision, 'candidate');
  return { data_dir, id, path, epoch, options, entry };
}

const extras = {
  'user note in scheduler root': () => ['notes.txt'],
  'unknown epoch': () => ['archive', 'backup.txt'],
  'another run’s queue alias': epoch => [epoch, 'request_queues', '__default_' + randomUUID() + '__', '__metadata__.json'],
  'unrelated queue id': epoch => [epoch, 'request_queues', 'default', '000000000000000.json'],
  'misplaced metadata': epoch => [epoch, '__metadata__.json'],
  'foreign statistics': epoch => [epoch, 'key_value_stores', 'default', 'CRAWLEE_CRAWLER_STATISTICS_' + randomUUID()],
  'foreign session metadata': epoch => [epoch, 'key_value_stores', 'default', 'CRAWLEE_SESSION_POOL_STATE_' + randomUUID() + '.__metadata__.json'],
  'nested directory instead of a file': epoch => [epoch, 'request_queues', 'default', 'nested', 'memo.csv']
};
for (const [name, parts] of Object.entries(extras)) test('full cleanup protects ' + name, async t => {
  const { data_dir, path, id, epoch, options, entry } = await run(t);
  const output = await exportRun(id, { data_dir, format: 'json' });
  const labels = parts(epoch);
  const folder = join(path, 'crawlee', ...labels.slice(0, -1));
  await mkdir(folder, { recursive: true });
  const other = join(folder, labels.at(-1));
  await writeFile(other, 'unrelated', { flag: 'wx' });
  const before = await entry();
  if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  assert.equal(before.reason, 'unknown_entry');
  assert.equal(await readFile(other, 'utf8'), 'unrelated');
  assert.equal(JSON.parse(await readFile(join(data_dir, output.path), 'utf8')).length, 1);
  assert.equal((await readRun(id, { data_dir })).status, 'success');
});

test('a stale receipt cannot classify a note as scheduler data', async t => {
  const { data_dir, id, path, options } = await run(t);
  const folder = join(data_dir, 'cleanup', id), staged = join(folder, 'run');
  await mkdir(folder, { recursive: true });
  await rename(path, staged);
  const items = await inventory(staged, 'run', () => {}, t.signal);
  const files = items.filter(item => item.kind === 'file');
  const changed = files.find(item => item.path === 'records.jsonl');
  await rename(join(staged, changed.path), join(staged, 'crawlee', 'notes.txt'));
  changed.path = 'crawlee/notes.txt';
  const receipt = { schema_version: '1', run_id: id, operation_id: randomUUID(), state: 'deleting',
    created_at: new Date().toISOString(), finished_at: null, source_id: 'fixture', snapshot_seq: 1,
    bytes: files.reduce((sum, f) => sum + f.size, 0), files: files.length, items };
  await writeFile(join(folder, 'receipt.json'), JSON.stringify(receipt));
  const entry = (await planCleanup(options)).entries.find(e => e.run_id === id);
  if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  assert.equal(entry.reason, 'invalid_cleanup_record');
  assert.equal((await readFile(join(staged, changed.path))).length, changed.size);
});

const invalid = '11111111-1111-1111-1111-111111111111';
const evidence = { raw: true, max_files: 5, max_bytes: 4096, retain_seconds: 600 };
for (const area of ['exports', 'snapshot', 'artifacts']) test('cleanup protects malformed UUID filenames in ' + area, async t => {
  const { data_dir, id, path, options, entry } = await run(t, { evidence });
  await exportRun(id, { data_dir, format: 'json' });
  const files = {
    exports: join(data_dir, 'exports', id, invalid + '.json'),
    snapshot: join(path, 'state.json.' + invalid + '.tmp'),
    artifacts: join(path, 'artifacts', '1000000000000-' + invalid + '.raw')
  };
  await writeFile(files[area], 'unrelated', { flag: 'wx' });
  const before = await entry();
  if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
  assert.equal(before.reason, 'unknown_entry');
  assert.equal(await readFile(files[area], 'utf8'), 'unrelated');
});

test('prune refuses an expired-looking artifact with a malformed UUID', async t => {
  const { data_dir, id, path } = await run(t, { evidence });
  const other = join(path, 'artifacts', '1000000000000-' + invalid + '.raw.tmp');
  await writeFile(other, 'unrelated', { flag: 'wx' });
  await assert.rejects(pruneLocal({ data_dir, target: {run_id: id}, apply: true }), { code: 'STORAGE_ERROR' });
  assert.equal(await readFile(other, 'utf8'), 'unrelated');
});

for (const area of ['runs', 'cleanup']) test('a non-UUID directory under ' + area + ' does not break a valid selection', async t => {
  const { data_dir, id, options } = await run(t);
  const folder = join(data_dir, area, invalid);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'keep'), 'mine');
  const entries = (await planCleanup(options)).entries;
  const ignored = entries.find(e => e.paths.includes(area + '/' + invalid));
  assert.equal(ignored.decision, 'protected');
  assert.equal(ignored.run_id, null);
  assert.equal(entries.find(e => e.run_id === id).decision, 'candidate');
  if (process.platform === 'linux') assert.equal((await executeCleanup(options)).totals.deleted_runs, 1);
  assert.equal(await readFile(join(folder, 'keep'), 'utf8'), 'mine');
});

const invalidCalls = {
  preview: data_dir => planCleanup({ data_dir, run_ids: [invalid] }),
  prune: data_dir => pruneLocal({ data_dir, target: { run_id: invalid } }),
  read: data_dir => readRun(invalid, { data_dir }),
  resume: data_dir => Array.fromAsync(resume(invalid, { data_dir })),
  export: data_dir => exportRun(invalid, { data_dir, format: 'json' })
};
for (const [name, invoke] of Object.entries(invalidCalls)) test(name + ' rejects a malformed UUID before opening storage', async t => {
  const root = await directory(t);
  await assert.rejects(invoke(root), { code: 'CONFIG_INVALID' });
  assert.deepEqual(await readdir(root), []);
});

for (const [name, extra] of Object.entries({
  'misspelled limit': { maxBytes: 1 }, 'null limit': { max_bytes: null },
  'invalid signal': { signal: {} }, 'wrong destination option': { output_dir: '/unused' }
})) test('export rejects ' + name + ' before publication', async t => {
  const { data_dir, id } = await run(t);
  await assert.rejects(exportRun(id, { data_dir, format: 'json', ...extra }), { code: 'CONFIG_INVALID' });
  assert.ok(!(await readdir(data_dir)).includes('exports'));
});
