import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPackagedBuild } from '../scripts/architecture.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rf4-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installed = join(root, 'consumer', 'node_modules', 'web-collector-core');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(installed, 'dist'), { recursive: true });
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2023', module: 'ESNext', rootDir: 'src', outDir: 'dist',
      lib: ['ES5'], types: [], declaration: true, strict: true, skipLibCheck: true },
    include: ['src/**/*.ts'],
  }));
  writeFileSync(join(root, 'src/index.ts'), 'export const count: number = 1;');
  writeFileSync(join(installed, 'dist/index.js'), 'export const count = 1;\n');
  writeFileSync(join(installed, 'dist/index.d.ts'), 'export declare const count: number;\n');
  const files = ['dist/index.js', 'README.md', 'dist/index.d.ts'].map(path => ({ path }));
  return { root, installed, files };
}

test('RF4 compares unordered packed outputs without creating a checkout build', t => {
  const { root, installed, files } = fixture(t);
  assert.equal(verifyPackagedBuild(root, files, installed), 2);
  assert.equal(existsSync(join(root, 'dist')), false);
});

for (const [name, change] of [
  ['obsolete module', files => files.push({ path: 'dist/old/module.js' })],
  ['obsolete declaration', files => files.push({ path: 'dist/old/module.d.ts' })],
  ['unrelated data', files => files.push({ path: 'dist/data.json' })],
  ['missing declaration', files => files.pop()],
  ['same count with a different path', files => { files[0].path = 'dist/old.js'; }],
  ['duplicate entry', files => files.push(files[0])],
]) test('RF4 rejects a packed build with ' + name, t => {
  const { root, installed, files } = fixture(t);
  change(files);
  assert.throws(() => verifyPackagedBuild(root, files, installed), /Packed dist paths differ/);
});

for (const [file, stale] of [
  ['index.js', 'export const count = 2;\n'],
  ['index.d.ts', 'export declare const count: string;\n'],
]) test('RF4 rejects and preserves stale installed bytes in ' + file, t => {
  const { root, installed, files } = fixture(t);
  const path = join(installed, 'dist', file);
  writeFileSync(path, stale);
  assert.throws(() => verifyPackagedBuild(root, files, installed), /Installed file differs/);
  assert.equal(readFileSync(path, 'utf8'), stale);
});
