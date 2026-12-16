import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyDeclarations, verifyModules, verifyReexports } from '../scripts/architecture.mjs';

function write(root, file, text) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const collect = `
commits.page();
decideRun({ phase: 'before_cleanup' });
decideRun({ phase: 'stops' });
decideRun({ phase: 'before_commit' });`;
const source = "export { read, type Info } from './api.js';";
const runtime = "export { read } from './api.js';";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rf4-architecture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prior = join(dir, 'prior'), root = join(dir, 'current');
  for (const tree of [prior, root]) {
    for (const [base, ext] of [['src', '.ts'], ['dist', '.js']]) {
      const put = (name, text) => write(tree, base + '/' + name + ext, text);
      put('index', base === 'src' ? source : runtime);
      put('api', 'export function read() {}' + (base === 'src' ? ' export type Info = string;' : ''));
      put('contracts/errors', 'export {};');
      put('contracts/schemas', 'export {};');
      put('core/run-decision', "import '../contracts/errors.js'; import '../contracts/schemas.js';");
      put('core/collect', collect);
      put('core/result-commit', `class ResultCommit { save() {
        this.store.commitPage(); this.store.appendEvent();
        this.store.unreportedPages(); this.store.unacknowledgedRecords();
      } }`);
    }
    write(tree, 'dist/index.d.ts', source);
  }
  return { root, prior };
}

test('RF4 accepts regrouped declarations, additional public names and equivalent literal accesses', t => {
  const { root, prior } = fixture(t);
  write(root, 'src/index.ts', source + "export { read as extra } from './api.js';");
  write(root, 'dist/index.js', runtime + "export { read as extra } from './api.js';");
  write(root, 'dist/index.d.ts', `export type { Info } from "./api.js";
    export { read as extra,
      read } from "./api.js";`);
  write(root, 'src/core/collect.ts', collect.replace('commits.page', "(commits['page'])") +
    "type Info = import('../api.js').Info;");
  write(root, 'dist/core/collect.js', collect + 'void import(`../api.js`);');
  verifyReexports(root, prior);
  assert.deepEqual(verifyModules(root, prior), { modules: 7, cycles: [] });
});

for (const [file, code, error] of [
  ['src/index.ts', '// ' + source, /Missing public exports/],
  ['dist/index.js', '// ' + runtime, /index.js disagrees/],
  ['dist/index.d.ts', '/* ' + source + ' */', /index.d.ts disagrees/],
  ['dist/index.d.ts', source.replace('type Info', 'Info'), /index.d.ts disagrees/],
  ['dist/index.js', runtime + runtime, /duplicate export read/],
]) test('RF4 rejects inconsistent entry ' + file + ' ' + error.source, t => {
  const { root, prior } = fixture(t);
  write(root, file, code);
  assert.throws(() => verifyReexports(root, prior), error);
});

test('RF4 compares public bindings with the baseline even if the three entries agree', t => {
  const { root, prior } = fixture(t);
  for (const file of ['src/index.ts', 'dist/index.d.ts', 'dist/index.js']) {
    write(root, file, (file.endsWith('.js') ? runtime : source).replace('read', 'other as read'));
  }
  assert.throws(() => verifyReexports(root, prior), /RF4 export read/);
});

for (const [name, file, code, error] of [
  ['type cycle', 'src/api.ts', "type Again = typeof import('./index.js');", /New source cycles/],
  ['missing type', 'src/api.ts', "type Lost = import('./absent.js').Lost;", /absent.ts/],
  ['missing require', 'src/api.ts', "import missing = require('./absent.js');", /absent.ts/],
  ['template cycle', 'dist/api.js', 'void import(`./index.js`);', /Compiled module cycles/],
  ['missing template', 'dist/api.js', 'void import((`./absent.js`));', /absent.js/],
  ['syntax', 'dist/api.js', 'const bad = ;', /Expression expected/],
  ['bracket', 'src/api.ts', "store?.['commitPage']?.();", /commitPage/],
  ['template', 'dist/api.js', 'store[`appendEvent`]();', /appendEvent/],
  ['parentheses', 'src/api.ts', '(store.unreportedPages)();', /unreportedPages/],
  ['type assertion', 'src/api.ts', '(store.unacknowledgedRecords as any)();', /unacknowledgedRecords/],
  ['duplicate page', 'src/api.ts', "commits['page']();", /commits.page/],
  ['duplicate phase', 'src/core/collect.ts', collect.replace('stops', 'before_cleanup'), /decideRun/],
  ['swapped phases', 'dist/core/collect.js',
    collect.replace(/before_cleanup|stops/g, phase => phase === 'stops' ? 'before_cleanup' : 'stops'), /decideRun/],
]) test('RF4 rejects ' + name, t => {
  const { root, prior } = fixture(t);
  write(root, file, code);
  assert.throws(() => verifyModules(root, prior), error);
});

test('RF4 checks module paths even when the output count is unchanged', t => {
  const { root, prior } = fixture(t);
  renameSync(join(root, 'dist/core/collect.js'), join(root, 'dist/core/stale.js'));
  assert.throws(() => verifyModules(root, prior), /Compiled module paths/);
});

// These cases leave the root re-export unchanged. The runtime must resolve
// the JS binding even when a declaration next to it still looks correct.
for (const [name, file, code, error] of [
  ['unexported implementation', 'dist/api.js', 'function read() {}', /runtime binding read/],
  ['renamed implementation', 'dist/api.js', 'export function readOther() {}', /runtime binding read/],
  ['broken forwarding', 'dist/api.js', "export { missing as read } from './contracts/errors.js';", /runtime binding read/],
  ['missing local alias', 'dist/api.js', 'export { missing as read };', /runtime binding read/],
  ['broken named import', 'dist/contracts/errors.js', "import { absent as other } from './schemas.js';", /runtime binding other/],
  ['missing default', 'dist/contracts/errors.js', "import value from './schemas.js';", /runtime binding value/],
  ['type syntax in JS', 'dist/api.js', 'export function read(): void {}', /Type annotations/],
]) test('RF4 rejects ' + name + ' behind a valid entry', t => {
  const { root, prior } = fixture(t);
  write(root, 'dist/api.d.ts', 'export declare function read(): void; export type Info = string;');
  write(root, file, code);
  verifyReexports(root, prior);
  assert.throws(() => verifyModules(root, prior), error);
});

test('RF4 follows a valid runtime alias without evaluating the module', t => {
  const { root, prior } = fixture(t);
  write(root, 'dist/api.js', "export { default as read } from './contracts/errors.js';");
  write(root, 'dist/contracts/errors.js', "throw new Error('do not load'); export default function readAll() {}");
  verifyModules(root, prior);
});

function declarationFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rf4-declarations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, 'tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2023', module: 'ESNext', rootDir: 'src', outDir: 'dist',
      lib: ['ES5'], types: [], strict: true, skipLibCheck: true },
    include: ['src/**/*.ts'],
  }));
  write(dir, 'src/index.ts', source);
  write(dir, 'src/api.ts', 'export type Info = string; export function read(input: unknown): Info { return String(input); }');
  write(dir, 'dist/index.d.ts', source);
  write(dir, 'dist/api.d.ts', 'export type Info = string;\nexport declare function read(input: unknown): Info;\n');
  return dir;
}

test('RF4 declaration validation accepts whitespace and comments without rewriting the file', t => {
  const dir = declarationFixture(t);
  const code = "export type Info = string; /* API */ export declare function read(\n input : unknown ) : Info;";
  write(dir, 'dist/api.d.ts', code);
  assert.equal(verifyDeclarations(dir), 2);
  assert.equal(readFileSync(join(dir, 'dist/api.d.ts'), 'utf8'), code);
});

for (const [name, text, error] of [
  ['malformed', 'export type Info = ;', /Invalid declaration/],
  ['narrowed input', 'export type Info = string; export declare function read(input: number): Info;', /Stale declaration/],
  ['changed result', 'export type Info = string; export declare function read(input: unknown): void;', /Stale declaration/],
  ['missing type', 'export declare function read(input: unknown): string;', /Stale declaration/],
  ['wrong kind', 'export declare const Info: string; export declare function read(input: unknown): string;', /Stale declaration/],
]) test('RF4 rejects a ' + name + ' declaration and preserves the evidence', t => {
  const dir = declarationFixture(t);
  write(dir, 'dist/api.d.ts', text);
  assert.throws(() => verifyDeclarations(dir), error);
  assert.equal(readFileSync(join(dir, 'dist/api.d.ts'), 'utf8'), text);
});

test('RF4 detects a renamed declaration without recreating it', t => {
  const dir = declarationFixture(t), file = join(dir, 'dist/api.d.ts');
  renameSync(file, join(dir, 'dist/obsolete.d.ts'));
  assert.throws(() => verifyDeclarations(dir), /Compiled declaration paths/);
  assert.equal(existsSync(file), false);
});

test('RF4 rejects an invalid source re-export even with intact declarations', t => {
  const dir = declarationFixture(t);
  write(dir, 'src/api.ts', 'export type Info = string; function read() {}');
  assert.throws(() => verifyDeclarations(dir), /read.*not exported/);
});
