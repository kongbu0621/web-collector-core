import assert from 'node:assert/strict';
import { partition, sha, shards } from './core.mjs';
import policy from './pr21.json' with { type: 'json' };

// Parse the pinned Node reporter's end-of-stream counters, including suite
// nodes (which appear as "ok" but do not count towards the test floor).
export function totals(tap) {
  const lines = tap.trimEnd().split(/\r?\n/);
  assert.equal(lines.shift(), 'TAP version 13');
  assert.match(lines.pop(), /^# duration_ms \d+(?:\.\d+)?$/);
  const footer = lines.splice(-7);
  const counts = {};
  for (const key of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const match = new RegExp('^# ' + key + ' (\\d+)$').exec(footer.shift());
    assert.ok(match && Number.isSafeInteger(+match[1]), 'Invalid TAP counter ' + key);
    counts[key] = +match[1];
  }
  assert.ok(counts.tests > 0);
  assert.equal(counts.pass, counts.tests);
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(counts[key], 0, key);

  // Nested subtests start a new numbering sequence and must close their own plan.
  const seen = [];
  let passed = 0, pendingParent;
  for (const line of lines) {
    const item = /^( *)(?:ok (\d+) - .*|1\.\.(\d+))$/.exec(line);
    if (!item) {
      assert.doesNotMatch(line, /^\s*(?:not ok\b|ok\b|Bail out!|TAP version|1\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b)/);
      continue;
    }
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
      assert.equal(Number(item[2]), seen[level], 'TAP ordinal');
      passed++;
    } else {
      assert.equal(seen.length, level + 1);
      assert.equal(Number(item[3]), seen.pop(), 'TAP plan');
      if (!level) counts.topLevel = Number(item[3]);
      else pendingParent = level - 1;
    }
  }
  assert.ok(counts.topLevel > 0 && seen.length === 0 && lines.at(-1) === '1..' + counts.topLevel);
  assert.equal(passed, counts.tests + counts.suites, 'TAP case count mismatch');
  return counts;
}

export function checkFiles(files, cases, counts) {
  const rows = cases.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.file).sort(), files, 'Missing or duplicate test file summaries');
  const sum = { tests: 0, suites: 0, topLevel: 0 };
  for (const row of rows) {
    assert.equal(row.success, true, row.file);
    const c = row.counts;
    assert.ok(c.tests > 0 && c.topLevel > 0 && c.tests === c.passed, row.file);
    for (const key of ['failed', 'cancelled', 'skipped', 'todo']) assert.equal(c[key], 0, row.file);
    for (const key of Object.keys(sum)) {
      assert.ok(Number.isSafeInteger(c[key]) && c[key] >= 0, row.file);
      sum[key] += c[key];
    }
  }
  for (const key of Object.keys(sum)) assert.equal(sum[key], counts[key], 'File/TAP mismatch: ' + key);
}

export function checkCore(files, readShard, head, run, attempt, build) {
  assert.match(run, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  assert.match(build, /^[a-f0-9]{64}$/);
  const parts = [];
  let tests = 0;
  for (let index = 1; index <= shards; index++) {
    const { manifest, tap, cases } = readShard(index);
    assert.equal(manifest.head, head);
    assert.equal(manifest.run, run);
    assert.match(manifest.attempt, /^[1-9]\d*$/);
    assert.ok(BigInt(manifest.attempt) <= BigInt(attempt), 'Future attempt');
    assert.equal(manifest.build, build, 'Shard tested a different build');
    assert.equal(manifest.node, process.version);
    assert.equal(manifest.index, index);
    assert.deepEqual(manifest.files, partition(files, index), 'Incorrect files in shard ' + index);
    assert.equal(manifest.hashes.tap, sha(tap), 'TAP digest mismatch in shard ' + index);
    assert.equal(manifest.hashes.cases, sha(cases), 'Case digest mismatch in shard ' + index);
    const counts = totals(tap);
    checkFiles(manifest.files, cases, counts);
    tests += counts.tests;
    parts.push({ index, attempt: manifest.attempt, files: manifest.files.length, ...counts, hashes: manifest.hashes });
  }
  assert.ok(tests >= policy.tests, 'Below PR 21 regression baseline');
  return { files: files.length, tests, pass: tests, build, parts };
}
