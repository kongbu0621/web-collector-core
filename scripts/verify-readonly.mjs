// Independent POSIX check. A process able to write the test directory cannot attest to denial.
import { mkdtemp, writeFile, chmod, readFile, rm, readdir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { collect, capabilities, exportRun, readRun, resume } from '../dist/index.js';
import { source, fixture } from '../tests/fixture.mjs';

const root = await mkdtemp(join(tmpdir(), 'wc-readonly-'));
let site, result;
const storage = { code: 'STORAGE_ERROR' };
async function denyWrites() {
  await chmod(root, 0o500);
  await assert.rejects(writeFile(join(root, 'write-test'), 'data', { flag: 'wx' }), { code: 'EACCES' });
  const report = await capabilities({ data_dir: root });
  assert.deepEqual(report.data_directory, { checked: true, writable: false });
  return report.data_directory;
}
async function expectNoEvents(stream) {
  const seen = [];
  await assert.rejects(async () => {
    for await (const event of stream) seen.push(event.type);
  }, storage);
  assert.deepEqual(seen, []);
  return seen.length;
}
try {
  site = await fixture();
  const path = join(root, 'sentinel');
  await writeFile(path, 'immutable');
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
  const options = { data_dir: root, source: source({ respect_robots_txt: false }) };
  const initial = await denyWrites();
  let events = await expectNoEvents(collect(request, options));
  assert.deepEqual(site.hits, []);
  assert.deepEqual(await readdir(root), ['sentinel']);

  // With existing locks and subdirectories, denial at the root used to
  // leave both new runs and resumed runs able to commit successfully.
  await chmod(root, 0o700);
  const paused = await Array.fromAsync(collect(request, { ...options, pause_signal: AbortSignal.abort() }));
  assert.equal(paused.at(-1).type, 'run_paused');
  const id = paused[0].run_id, data = { data_dir: root };
  const snapshot = await readRun(id, data);
  const report = await exportRun(id, { ...data, format: 'json' });
  const journal = join(root, 'runs', id, 'run.sqlite');
  const before = await readFile(journal);
  const initialized = await denyWrites();
  events += await expectNoEvents(collect(request, options));
  events += await expectNoEvents(resume(id, data));
  await assert.rejects(exportRun(id, { ...data, format: 'json' }), storage);
  assert.deepEqual(await readRun(id, data), snapshot);
  assert.deepEqual(await readFile(journal), before);
  assert.deepEqual(await readdir(join(root, 'runs')), [id]);
  assert.deepEqual(await readdir(join(root, 'exports', id)), [basename(report.path)]);
  await chmod(root, 0o700);
  // Write and search still work with mode 0300. Directory sync needs a
  // readable handle even when both locks and the entire run already exist.
  for (const dir of [root, join(root, 'runs')]) {
    await chmod(dir, 0o300);
    try {
      await assert.rejects(async () => {
        const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
        await handle.close();
      }, {code: 'EACCES'});
      events += await expectNoEvents(resume(id, data));
      assert.deepEqual(await readRun(id, data), snapshot);
      assert.deepEqual(await readFile(journal), before);
    } finally { await chmod(dir, 0o700); }
  }
  const network = site.hits.length;
  assert.equal(network, 0);
  const rest = await Array.fromAsync(resume(id, data));
  assert.equal(rest.at(-1).data.status, 'success');
  assert.equal(rest.at(-1).data.counts.records, 1);
  assert.equal(site.hits.length, 1);
  assert.equal(await readFile(path, 'utf8'), 'immutable');
  result = { test: 'A21', access: 'EACCES', mode: '0500', writable: initial.writable, status: storage.code,
    events, network, existing_file_unchanged: true, initialized: { writable: initialized.writable, denied: ['collect', 'resume', 'export'] },
    sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
    journal_unchanged: true, restored: { status: rest.at(-1).data.status, network: site.hits.length } };
} finally {
  try { await site?.close(); }
  finally { await chmod(root, 0o700); await rm(root, { recursive: true, force: true }); }
}
console.log(JSON.stringify(result));
