// Independent POSIX check. A process able to write the test directory cannot attest to denial.
import { mkdtemp, writeFile, chmod, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { collect, capabilities } from '../dist/index.js';
import { source, fixture } from '../tests/fixture.mjs';

const root = await mkdtemp(join(tmpdir(), 'wc-readonly-'));
let site;
try {
  site = await fixture();
  const path = join(root, 'sentinel');
  await writeFile(path, 'immutable');
  await chmod(root, 0o500);
  await assert.rejects(writeFile(join(root, 'write-test'), 'data'), { code: 'EACCES' });
  const report = await capabilities({ data_dir: root });
  assert.deepEqual(report.data_directory, { checked: true, writable: false });
  const stream = collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] },
    { source: source(), data_dir: root });
  const seen = [];
  await assert.rejects(async () => {
    for await (const e of stream) seen.push(e.type);
  }, { code: 'STORAGE_ERROR' });
  assert.deepEqual(seen, []);
  assert.deepEqual(site.hits, []);
  assert.deepEqual(await readdir(root), ['sentinel']);
  assert.equal(await readFile(path, 'utf8'), 'immutable');
  console.log(JSON.stringify({ test: 'A21', access: 'EACCES', mode: '0500',
    writable: report.data_directory.writable, status: 'STORAGE_ERROR',
    events: seen.length, network: site.hits.length, existing_file_unchanged: true }));
} finally {
  try { await site?.close(); }
  finally { await chmod(root, 0o700); await rm(root, { recursive: true, force: true }); }
}
