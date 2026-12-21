import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySdkConsumer } from '../scripts/architecture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const consumer = join(root, 'tests/rf4-sdk-consumer.mts');
const entry = join(root, 'dist/index.d.ts');

test('RF4 consumer compiles through the actual package entry', () => {
  verifySdkConsumer(consumer, entry);
});

test('RF4 consumer cannot silently use a different installation', () => {
  assert.throws(() => verifySdkConsumer(consumer, join(root, 'other/dist/index.d.ts')), /did not load/);
});

// Test the consumer independently of the source-to-declaration comparison.
// Copy only the package surface and give the fixture its own module resolution.
for (const [name, file, from, to, diagnostic] of [
  ['collect without a source', 'core/collect', 'source: unknown;',
    'source?: unknown;', /TS2578/],
  ['resume loses next()', 'core/collect', 'options: ResumeOptions): AsyncGenerator<CollectEvent>',
    'options: ResumeOptions): AsyncIterable<CollectEvent>', /AsyncGenerator/],
  ['incomplete export report', 'storage/export', 'Promise<ExportReport>', 'Promise<Partial<ExportReport>>', /Partial/],
  ['sync-only adapters', 'adapters/plugin-contract', 'AdapterResult | Promise<AdapterResult>', 'AdapterResult', /Promise/],
]) test('RF4 consumer rejects ' + name, t => {
  const dir = mkdtempSync(join(tmpdir(), 'rf4-sdk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules/web-collector-core'), filePath = join(pkg, 'dist', file + '.d.ts');
  mkdirSync(pkg, { recursive: true });
  copyFileSync(join(root, 'package.json'), join(pkg, 'package.json'));
  cpSync(join(root, 'dist'), join(pkg, 'dist'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(pkg, 'node_modules'), 'junction');
  const check = join(dir, 'consumer.mts');
  copyFileSync(consumer, check);
  const original = readFileSync(filePath, 'utf8');
  assert.ok(original.includes(from));
  writeFileSync(filePath, original.replace(from, to));
  assert.throws(() => verifySdkConsumer(check, join(pkg, 'dist/index.d.ts')), error => {
    assert.match(error.message, /RF4 SDK consumer failed: .*consumer\.mts/);
    assert.match(error.message, diagnostic);
    return true;
  });
});
