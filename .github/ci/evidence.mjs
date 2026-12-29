import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import policy from './pr21.json' with { type: 'json' };

export const shards = 8;
export const minimumCoreTests = policy.tests + Object.values(policy.coreRegressions).flat().length;
export function partition(files, index) {
  assert.ok(Number.isInteger(index) && index >= 1 && index <= shards);
  return files.filter((_, i) => i % shards === index - 1);
}

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const decodeText = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

// Keep each inode pinned until this synchronous check has finished with
// the entire group. A later read or npm pack can outlive an earlier file.
export function withEvidenceFiles(dir, verify) {
  using handles = new DisposableStack();
  const checks = [];
  const read = file => {
    assert.ok(!handles.disposed, 'Evidence reader already closed');
    const path = join(dir, file);
    const before = lstatSync(path, { bigint: true });
    assert.ok(before.isFile(), 'Expected a regular evidence file: ' + file);
    const unchanged = stat => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino &&
      stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    handles.defer(() => closeSync(fd));
    const sameFile = () => unchanged(fstatSync(fd, { bigint: true }));
    const samePath = () => unchanged(lstatSync(path, { bigint: true }));
    assert.ok(sameFile(), 'Recorded evidence changed while opening: ' + file);
    const bytes = readFileSync(fd);
    assert.ok(BigInt(bytes.length) === before.size && sameFile() && samePath(),
      'Recorded evidence changed while reading: ' + file);
    checks.push(() => assert.ok(sameFile() && samePath(), 'Recorded evidence changed during verification: ' + file));
    return bytes;
  };
  // A passing step must still refer to the same files when the entire
  // report is accepted. Check each step immediately and keep its handles
  // in the enclosing scope for the final check, even across later steps.
  const group = validate => {
    assert.ok(!handles.disposed, 'Evidence reader already closed');
    const start = checks.length;
    const result = validate(read);
    assert.notEqual(typeof result?.then, 'function', 'Evidence verification must be synchronous');
    for (let i = start; i < checks.length; i++) checks[i]();
    return result;
  };
  return group(() => verify(read, group));
}

// Validate the original token before JSON numbers such as 2.0 and 2e0
// become indistinguishable from the integer emitted by the reporter.
export function checkCount(_, token) {
  assert.ok(/^(0|[1-9]\d*)$/.test(token) && Number.isSafeInteger(Number(token)), 'Expected integer count or size');
}

// report.mjs writes JSON.stringify numbers. Check the spelling before JSON
// parsing erases the distinction between an integer count and e.g. 4e0.
export function decodeResult(bytes) {
  return decodeJson(bytes, 'result.json', false, (_, token) => {
    assert.ok(token === String(Number(token)), 'Unexpected number format in result.json');
  });
}

function checkDuration(line, prefix) {
  assert.ok(line?.startsWith(prefix), 'Missing TAP duration');
  const value = line.slice(prefix.length);
  assert.ok(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/.test(value) && Number.isFinite(Number(value)), 'Invalid TAP duration');
}

// Node's pinned TAP reporter gives every successful test and suite a
// diagnostic block. A test with children can look just like a suite.
function resultType(lines, index, indent) {
  assert.equal(lines[index], indent + '---', 'Missing TAP diagnostics');
  checkDuration(lines[index + 1], indent + 'duration_ms: ');
  const type = lines[index + 2];
  assert.ok(type === indent + "type: 'test'" || type === indent + "type: 'suite'", 'Invalid TAP result type');
  assert.equal(lines[index + 3], indent + '...', 'Incomplete TAP diagnostics');
  return type.endsWith("'suite'") ? 'suite' : 'test';
}

// A final line ending is optional. trimEnd() would also discard extra
// records and non-JSON characters such as a trailing BOM.
const linesOf = text => text.replace(/\r?\n$/, '').split(/\r?\n/);

// Only the footer following the final plan contains counters. Lines such as
// "# tests completed" in the body can be ordinary output from a passing test.
export function totals(tap, results = []) {
  const lines = linesOf(tap);
  assert.equal(lines.shift(), 'TAP version 13');
  checkDuration(lines.pop(), '# duration_ms ');
  const footer = lines.splice(-7);
  const counts = {};
  for (const key of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const match = new RegExp('^# ' + key + ' (\\d+)$').exec(footer.shift());
    assert.ok(match && Number.isSafeInteger(+match[1]) && String(+match[1]) === match[1], 'Invalid TAP counter ' + key);
    counts[key] = +match[1];
  }
  assert.ok(counts.tests > 0);
  assert.equal(counts.pass, counts.tests);
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(counts[key], 0, key);

  // Nested subtests start a new numbering sequence and must close their own plan.
  const seen = [];
  let tests = 0, suites = 0, pendingParent;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const item = /^( *)(?:ok (\d+) - .*|1\.\.(\d+))$/.exec(line);
    assert.ok(item, 'Unexpected TAP line: ' + line.slice(0, 120));
    assert.doesNotMatch(line, /\s#\s*(?:skip|todo)\b/i);
    const level = item[1].length / 4;
    assert.ok(Number.isInteger(level) && level >= seen.length - 1);
    assert.equal(counts.topLevel, undefined, 'Duplicate TAP plan');
    if (pendingParent !== undefined) {
      assert.ok(item[2] && level === pendingParent, 'Missing parent result');
      pendingParent = undefined;
    }
    if (item[2]) {
      seen[level] = (seen[level] ?? 0) + 1;
      assert.equal(item[2], String(seen[level]), 'TAP ordinal');
      const type = resultType(lines, i + 1, item[1] + '  ');
      i += 4;
      results.push([line, type]);
      if (type === 'suite') suites++;
      else tests++;
    } else {
      assert.equal(seen.length, level + 1);
      assert.equal(item[3], String(seen.pop()), 'TAP plan');
      if (!level) counts.topLevel = Number(item[3]);
      else pendingParent = level - 1;
    }
  }
  assert.ok(counts.topLevel > 0 && seen.length === 0 && lines.at(-1) === '1..' + counts.topLevel);
  assert.equal(tests, counts.tests, 'TAP test count mismatch');
  assert.equal(suites, counts.suites, 'TAP suite count mismatch');
  return counts;
}

export function checkNames(checks, names, context = '') {
  assert.ok(Array.isArray(checks) && checks.every(name => typeof name === 'string' && name.trim()));
  const seen = new Set(checks);
  assert.equal(seen.size, checks.length, context + 'Duplicate check');
  for (const name of names) assert.ok(seen.has(name), context + 'Missing check ' + name);
  return { checks: seen.size };
}

// A suite or a nested result with the same label cannot stand in for the
// required top-level test. Ordinals can change as new regressions are added.
export function checkTopLevelTests(results, required, context) {
  assert.ok(Array.isArray(required) && required.length && new Set(required).size === required.length);
  const names = results.filter(([line, type]) => type === 'test' && line.startsWith('ok '))
    .map(([line]) => line.replace(/^ok \d+ - /, ''));
  checkNames(names, required, context);
}

// With --test-concurrency=1, each file occupies a consecutive slice of TAP.
// Bind that slice to the passes seen by Node for the same entry file.
export function checkFiles(files, cases, tap, requiredTests = {}, onFile) {
  const results = [];
  const counts = totals(tap, results);
  assert.ok(cases.trim(), 'Missing test file summaries');
  const rows = linesOf(cases).map(line => decodeJson(Buffer.from(line), 'case summary', false, checkCount));
  assert.deepEqual(rows.map(r => r.file), files, 'Missing, duplicate or out-of-order test file summaries');
  const sum = { tests: 0, suites: 0, topLevel: 0 };
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['counts', 'file', 'resultsSha256', 'success'], row.file);
    assert.equal(row.success, true, row.file);
    const c = row.counts;
    assert.deepEqual(Object.keys(c).sort(),
      ['cancelled', 'failed', 'passed', 'skipped', 'suites', 'tests', 'todo', 'topLevel'], row.file);
    assert.ok(c.tests > 0 && c.topLevel > 0 && c.tests === c.passed, row.file);
    for (const key of ['failed', 'cancelled', 'skipped', 'todo']) assert.equal(c[key], 0, row.file);
    const start = sum.tests + sum.suites;
    for (const key of Object.keys(sum)) {
      assert.ok(Number.isSafeInteger(c[key]) && c[key] >= 0, row.file);
      sum[key] += c[key];
    }
    const entries = results.slice(start, sum.tests + sum.suites);
    assert.equal(entries.filter(([line]) => line.startsWith('ok ')).length, c.topLevel, 'Top-level count: ' + row.file);
    assert.equal(entries.filter(([, type]) => type === 'suite').length, c.suites, 'Suite count: ' + row.file);
    assert.equal(sha(JSON.stringify(entries)), row.resultsSha256, 'TAP results differ for ' + row.file);
    // Node reports children before their parent. Every file must end at the root.
    assert.ok(entries.at(-1)?.[0].startsWith('ok '), 'Incomplete TAP tree at file boundary: ' + row.file);
    onFile?.(row.file, entries);
    if (Object.hasOwn(requiredTests, row.file))
      checkTopLevelTests(entries, requiredTests[row.file], row.file + ': ');
  }
  for (const key of Object.keys(sum)) assert.equal(sum[key], counts[key], 'File/TAP mismatch: ' + key);
  return counts;
}

export function checkCore(files, readShard, { head, run, attempt, build, testsSha256 }, onFile) {
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.match(build, /^[a-f0-9]{64}$/);
  assert.match(testsSha256, /^[a-f0-9]{64}$/);
  for (const file of Object.keys(policy.coreRegressions)) {
    assert.ok(files.includes(file), 'Missing core regression file: ' + file);
  }
  const parts = [];
  let tests = 0;
  for (let index = 1; index <= shards; index++) {
    const { manifest, tap, cases } = readShard(index);
    assert.equal(manifest.head, head);
    assert.equal(manifest.run, run);
    assert.match(manifest.attempt, /^[1-9]\d*$/);
    assert.ok(BigInt(manifest.attempt) <= BigInt(attempt), 'Future attempt');
    assert.equal(manifest.build, build, 'Shard tested a different build');
    assert.equal(manifest.testsSha256, testsSha256, 'Different test inputs in shard ' + index);
    assert.equal(manifest.node, process.version);
    assert.equal(manifest.index, index);
    assert.deepEqual(manifest.files, partition(files, index), 'Incorrect files in shard ' + index);
    assert.equal(manifest.hashes.tap, sha(tap), 'TAP digest mismatch in shard ' + index);
    assert.equal(manifest.hashes.cases, sha(cases), 'Case digest mismatch in shard ' + index);
    const counts = checkFiles(manifest.files, cases, tap, policy.coreRegressions, onFile);
    tests += counts.tests;
    parts.push({ index, attempt: manifest.attempt, files: manifest.files.length, ...counts, hashes: manifest.hashes });
  }
  assert.ok(tests >= minimumCoreTests, 'Below PR 21 regression baseline plus required core regressions');
  return { files: files.length, tests, pass: tests, build, testsSha256, parts };
}
