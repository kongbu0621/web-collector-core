import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha } from './evidence.mjs';
import { checkInventory, reviewConsumer, verify } from './report.mjs';

test('Dependency evidence rejects conflicting package fields and non-integer source counts', t => {
  const data = JSON.parse(execFileSync(process.execPath, ['scripts/verify-dependencies.mjs']));
  checkInventory(data);
  for (const change of [
    r => r.status = 'FAIL', r => r.version += '-other',
    r => r.success = false, r => r.failed = 1, r => r.approved = true,
    r => r.packages[0].success = false, r => r.packages[0].redistribution_clearance = 'APPROVED',
    r => r.packages[0].integrity = 'conflicting', r => delete r.packages[0].installed,
  ]) {
    const copy = structuredClone(data);
    change(copy);
    assert.throws(() => checkInventory(copy));
  }

  const dir = mkdtempSync(join(tmpdir(), 'report-inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inventory = verify(dir).inventory;
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify({ version: data.version }));
  for (const field of ['dependency_count', 'installed', 'MIT']) {
    const value = field === 'MIT' ? data.declarations.MIT : data[field];
    const input = JSON.stringify(data);
    for (const suffix of ['.0', 'e0']) {
      const bytes = input.replace('"' + field + '":' + value, '$&' + suffix);
      assert.notEqual(bytes, input);
      assert.deepEqual(JSON.parse(bytes), data);
      writeFileSync(join(dir, 'dependencies.json'), bytes);
      assert.throws(() => inventory({ sha256: sha(bytes) }), /Expected integer count/);
    }
  }
});

test('Partial dependency checks independently bind both notice catalogues to reviewed bytes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-catalogues-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = JSON.parse(execFileSync(process.execPath, ['scripts/verify-dependencies.mjs']));
  const source = 'docs/evidence/v01-npm-notices.json';
  const consumer = 'docs/evidence/v01-consumer-notices.json';
  mkdirSync(join(dir, 'docs/evidence'), { recursive: true });
  for (const path of ['package.json', 'package-lock.json', 'browsers.lock.json', source, consumer])
    copyFileSync(path, join(dir, path));
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    checkInventory(data);
    const catalog = JSON.parse(readFileSync(source));
    const row = data.packages.find(p => p.notices.length);
    row.notices[0].sha256 = catalog.packages[row.path][0].sha256 = 'a'.repeat(64);
    writeFileSync(source, JSON.stringify(catalog));
    assert.throws(() => checkInventory(data), /Review the original archives/);
    const deps = { differences: [], sourceOnly: [] };
    assert.equal(reviewConsumer(deps, 'linux-x64').status, 'BLOCKED');
    writeFileSync(consumer, readFileSync(consumer, 'utf8') + '\n');
    assert.throws(() => reviewConsumer(deps, 'linux-x64'), /Review the original archives/);
  } finally {
    process.chdir(cwd);
  }
});

test('Installed licence notices exactly match pinned archives including nested terms and optional binaries', () => {
  const data = JSON.parse(execFileSync(process.execPath, ['scripts/verify-dependencies.mjs']));
  checkInventory(data);
  const lookup = (r, name) => r.packages.find(p => p.path === 'node_modules/' + name);
  const names = name => lookup(data, name).notices.map(n => n.name);
  assert.deepEqual(names('type-fest'), ['license-cc0', 'license-mit']);
  assert.deepEqual(names('emoji-regex'), ['LICENSE-MIT.txt']);
  assert.ok(names('ua-parser-js').includes('dist/icons/color/LICENSE.md'));
  assert.ok(names('undici').includes('lib/web/fetch/LICENSE'));
  assert.ok(names('@vladfrangu/async_event_emitter').includes('THIRD_PARTY_LICENSE.md'));
  for (const mutate of [
    (r, p) => p.notices.pop(),
    (r, p) => p.notices.push(p.notices[0]),
    (r, p) => p.notices[1].name = '../LICENSE',
    (r, p) => p.notices[0].sha256 = 'a'.repeat(64),
    (r, p) => p.notices[0].sha256 = p.notices[1].sha256,
    r => r.lock_sha256 = 'b'.repeat(64),
    r => lookup(r, 'ua-parser-js').notices.pop(),
    r => { lookup(r, 'impit-linux-' + r.architecture + '-gnu').installed = false; r.installed--; },
    r => { lookup(r, 'impit-win32-x64-msvc').installed = true; r.installed++; },
    r => r.redistribution_clearance = 'PASS',
  ]) {
    const copy = structuredClone(data);
    mutate(copy, lookup(copy, 'type-fest'));
    assert.throws(() => checkInventory(copy));
  }
});

test('Consumer review distinguishes new resolutions and checks the correct native optional tree', () => {
  const { sourceOnly, differences } = JSON.parse(readFileSync('docs/evidence/v01-consumer-notices.json'));
  const packages = Object.entries(JSON.parse(readFileSync('package-lock.json')).packages);
  for (const platform of ['linux-x64', 'linux-arm64', 'win32-x64']) {
    const [os, cpu] = platform.split('-');
    const omitted = packages.filter(([, p]) => p.os?.[0] && (p.os[0] !== os ||
      p.cpu?.[0] !== cpu || p.libc?.[0] === 'musl')).map(([key]) => key).sort();
    const deps = { sourceOnly, differences, omitted };
    const check = () => reviewConsumer(deps, platform);
    assert.equal(check().status, 'PASS');
    for (const change of [d => d.differences[0].version += '-new', d => d.differences[0].license += '-changed',
      d => d.differences[0].integrity += 'x', d => d.sourceOnly.pop(), d => d.differences.pop()]) {
      const altered = structuredClone(deps);
      change(altered);
      assert.equal(reviewConsumer(altered, platform).status, 'BLOCKED');
    }
    omitted.pop();
    assert.throws(check, /optional platform packages/);
  }
});
