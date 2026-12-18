import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneLocal } from '../dist/index.js';
import { retainEvidence } from '../dist/storage/evidence.js';

const storage = { code: 'STORAGE_ERROR' };
const expired = () => '1000000000000-' + randomUUID() + '.raw';
async function directory(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 's53-inventory-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const run_id = randomUUID(), dir = join(data_dir, 'runs', run_id);
  const area = join(dir, 'artifacts');
  await mkdir(area, { recursive: true });
  await writeFile(join(dir, 'writer.sqlite'), '');
  const prune = apply => pruneLocal({ data_dir, target: { run_id }, apply });
  return { area, run_id, prune };
}

// Mutate the real directory after its final read, before the owner uses the list.
// Pick the last entry actually returned, independent of directory iteration order.
async function changeOnClose(t, area, change, work) {
  const open = fs.promises.opendir;
  let changed = false;
  const hook = t.mock.method(fs.promises, 'opendir', async (path, ...args) => {
    const dir = await open(path, ...args);
    if (path !== area) return dir;
    const read = dir.read.bind(dir), close = dir.close.bind(dir);
    let last;
    dir.read = async () => {
      const entry = await read();
      if (entry) last = entry.name;
      return entry;
    };
    dir.close = async () => {
      await close();
      await change(last);
      changed = true;
    };
    return dir;
  });
  syncBuiltinESMExports();
  try { await work(); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(changed, true);
}

for (const apply of [false, true]) for (const change of ['new entry', 'last file rewritten', 'live file resized']) {
  test('S5.3 prune rejects stale inventory before any removal / ' + change + ' apply=' + apply, async t => {
    const { area, prune } = await directory(t);
    const names = [expired(), expired()];
    const live = '9000000000000-' + randomUUID() + '.png.tmp';
    if (change === 'live file resized') names.push(live);
    for (const name of names) await writeFile(join(area, name), 'old');
    await utimes(area, 1, 1);
    let modified;
    await changeOnClose(t, area, async last => {
      if (change === 'new entry') await writeFile(join(area, 'unknown'), 'keep');
      else {
        modified = change === 'last file rewritten' ? last : live;
        await writeFile(join(area, modified), change === 'last file rewritten' ? 'new' : 'larger');
        await utimes(join(area, modified), 2, 2);
      }
    }, () => assert.rejects(prune(apply), storage));
    for (const name of names) assert.equal(await readFile(join(area, name), 'utf8'),
      name !== modified ? 'old' : name === live ? 'larger' : 'new');
    if (change === 'new entry') {
      await assert.rejects(prune(true), storage);
      assert.equal(await readFile(join(area, 'unknown'), 'utf8'), 'keep');
      await rm(join(area, 'unknown'));
    }
    assert.equal((await prune(false)).bytes, 6);
    assert.equal((await prune(true)).removed, 2);
    assert.equal((await prune(true)).removed, 0);
    assert.deepEqual(await readdir(area), names.includes(live) ? [live] : []);
  });
}

for (const limit of ['files', 'bytes']) {
  test('S5.3 retain does not spend stale ' + limit + ' allowance after directory scan', async t => {
    const { area, run_id } = await directory(t);
    const evidence = { raw: true, max_files: 2, max_bytes: 8, retain_seconds: 60 };
    const store = { run_id, evidenceDirectory: area, checkWriter() {}, committedEvidenceSizes: () => new Map(),
      evidenceDeadline: () => Infinity, stageEvidence: (_, confirm) => confirm() };
    const save = () => retainEvidence(store, { evidence }, { text: 'abcd' });
    const first = join(area, expired());
    await writeFile(first, 'abcd');
    await utimes(area, 1, 1);
    await changeOnClose(t, area, () => limit === 'files' ? writeFile(join(area, expired() + '.tmp'), '')
      : writeFile(first, 'abcde'), () => assert.rejects(save(), storage));
    assert.equal((await readdir(area)).length, limit === 'files' ? 2 : 1);
    assert.deepEqual(await save(), { files: [], omitted: [{ kind: 'raw', reason: 'capacity' }] });
  });
}
