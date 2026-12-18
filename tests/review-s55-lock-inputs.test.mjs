import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseUniqueJson } from '../dist/adapters/plain-json.js';
import { readBoundedUtf8 } from '../dist/storage/bounded-file.js';

const run = promisify(execFile);
const verifier = fileURLToPath(new URL('../scripts/verify-dependencies.mjs', import.meta.url));
const original = await readFile('browsers.lock.json', 'utf8');
const sample = extra => '{' + extra + ',' + original.slice(1);
const ceiling = 1_048_576;

async function fixture(t, bytes) {
  const cwd = await mkdtemp(join(tmpdir(), 'collector-lock-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const path of ['package.json', 'package-lock.json']) await copyFile(path, join(cwd, path));
  await symlink(await realpath('node_modules'), join(cwd, 'node_modules'), 'junction');
  await writeFile(join(cwd, 'browsers.lock.json'), bytes);
  return cwd;
}

for (const [label, bytes, valid] of [
  ['duplicate builds', sample('"builds":{}')],
  ['escaped duplicate builds', sample('"bu\\u0069lds":{}')],
  ['nested duplicate', sample('"notes":[{"x":1,"\\u0078":1}]')],
  ['corrupt UTF-8', Buffer.concat([Buffer.from('{"note":"'), Buffer.of(255), Buffer.from('",'+original.slice(1))])],
  ['oversize', original.padEnd(ceiling + 1)],
  ['overflow', sample('"note":1e400')],
  ['underflow', sample('"note":1e-400')],
  ['rounded decimal', sample('"note":0.10000000000000001')],
  ['rounded integer', sample('"note":9007199254740993')],
  ['UTF-8 BOM at byte ceiling', ('\uFEFF' + original).padEnd(ceiling - 2), true],
  ['multibyte over byte ceiling', sample('"note":"界"').padEnd(ceiling - 1)],
  ['escaped punctuation and exact decimal', sample('"note":["a:b\\"c",1.200e0]'), true],
]) {
  test('S5.5 inventory agrees with runtime lock decoding / ' + label, async t => {
    const cwd = await fixture(t, bytes);
    const runtime = async () => parseUniqueJson(await readBoundedUtf8(join(cwd, 'browsers.lock.json'), ceiling));
    if (!valid) {
      await assert.rejects(runtime());
      await assert.rejects(run(process.execPath, [verifier], { cwd }), e => e.code === 1 && !e.stdout);
    } else {
      const builds = (await runtime()).builds;
      const report = JSON.parse((await run(process.execPath, [verifier], { cwd })).stdout);
      assert.equal(report.browser_lock_sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.deepEqual(report.external_browser_artifacts.map(item => item.name), Object.keys(builds));
    }
  });
}

for (const [file, key] of [['package.json','name'], ['package-lock.json','packages']]) {
  test('S5.5 inventory rejects ambiguous npm input / ' + file, async t => {
    const cwd = await fixture(t, original);
    const path = join(cwd, file);
    const text = await readFile(path, 'utf8');
    await writeFile(path, '{"' + key + '":null,' + text.slice(1));
    await assert.rejects(run(process.execPath, [verifier], { cwd }), e => e.code === 1 && !e.stdout);
  });
}
