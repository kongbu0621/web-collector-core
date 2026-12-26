import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { checkInventory, reviewConsumer } from './report.mjs';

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
