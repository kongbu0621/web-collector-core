import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile, symlink, mkdir, readdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'install-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root,'package'), cache = join(root,'cache');
  await mkdir(join(pkg,'scripts'), { recursive:true });
  const script = join(pkg,'scripts','install-browsers.mjs');
  await copyFile('scripts/install-browsers.mjs',script);
  const builds = {};
  // Tiny existing cache exercises only path checks; real launches have their own suite.
  for (const name of ['chromium-headless','camoufox']) {
    const dir = join(cache, name + '-fixture');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'item'), 'local', { mode: 0o700 });
    builds[name] = { version:'fixture', executable:'item', files:{ item:createHash('sha256').update('local').digest('hex') } };
  }
  await writeFile(join(pkg,'browsers.lock.json'), JSON.stringify({schema_version:'1',platform:process.platform+'-'+process.arch,builds}));
  const install = path => promisify(execFile)(process.execPath,[script,'--cache-dir',path,'--archive-dir',root]);
  return { root,pkg,cache,install };
}
test('installer rejects dot-prefixed descendants and symlinked ancestors before cache creation', async t => {
  const { root, pkg, install } = await setup(t);
  await symlink(pkg, join(root,'alias'), 'junction');
  for (const target of [join(pkg,'..nested'), join(root,'alias','new-dir')]) {
    await assert.rejects(install(target));
  }
  assert.deepEqual((await readdir(pkg)).sort(), ['browsers.lock.json','scripts']);
});
test('installer never follows a pre-existing staging file or a substituted build directory', async t => {
  const { root, cache, install } = await setup(t);
  const path = join(cache,'manifest.json.tmp');
  await writeFile(path,'preserve');
  const installed = JSON.parse((await install(cache)).stdout);
  assert.equal(await readFile(path,'utf8'), 'preserve');
  const prior = await readFile(installed.manifest);
  const outside = join(root,'elsewhere');
  await mkdir(outside);
  await writeFile(join(outside,'item'),'local');
  await rm(join(cache,'camoufox-fixture'),{recursive:true});
  await symlink(outside,join(cache,'camoufox-fixture'),'junction');
  await assert.rejects(install(cache));
  assert.deepEqual(await readFile(installed.manifest), prior);
});
