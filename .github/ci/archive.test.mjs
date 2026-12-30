import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { archiveSnapshot, stagedSnapshot } from './archive.mjs';
import { baselineInputs } from './baseline.mjs';
import { sha } from './evidence.mjs';
import { verify } from './report.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(dir) {
  const { version } = JSON.parse(readFileSync('package.json'));
  const put = name => {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'fixture');
  };
  for (const file of ['baseline.json', 'dependencies.json', 'architecture.json', 'compatibility.json',
    'readonly.json', 'consumer.json', 'pack.json', 'result.json', 'schemas.txt', 'report-tests.tap',
    'summary.md', 'web-collector-core-' + version + '.tgz', 'windows/windows.json',
    'browsers/browsers.json', 'browsers/network.json', 'browsers/cases.ndjson', 'browsers/results.tap']) put(file);
  for (let i = 1; i <= 8; i++) {
    for (const file of ['files.json', 'cases.ndjson', 'results.tap']) put('shards/core-' + i + '/' + file);
  }
  return put;
}

test('complete replay requires exactly the rebuilt files and schemas even when both trees are missing', t => {
  const root = scratch(t);
  const dir = join(root, 'artifacts', 'ci');
  fixture(dir);
  const snapshot = () => archiveSnapshot(dir, false);
  assert.throws(snapshot, /Missing archive files/);
  for (const folder of ['dist', 'schemas']) cpSync(folder, join(root, folder), { recursive: true });
  assert.equal(snapshot().scope, 'complete');
  for (const name of ['dist/index.js', 'dist/index.d.ts', 'schemas/request.schema.json']) {
    const file = join(root, name);
    const original = readFileSync(file);
    writeFileSync(file, Buffer.alloc(original.length));
    assert.throws(snapshot, /Archived file differs/);
    writeFileSync(file, original);
  }
  writeFileSync(join(root, 'dist/extra.js'), '');
  assert.throws(snapshot, /Unexpected archive entry/);
});

test('evidence replay rejects links, additional packages and stale or missing shard files', t => {
  const dir = scratch(t);
  const put = fixture(dir);
  const snapshot = () => archiveSnapshot(dir, false);
  const first = snapshot();
  assert.equal(first.scope, 'evidence');
  for (const file of ['other.tgz', 'browsers/extra.json', 'shards/core-1/extra.txt', 'windows/extra.json']) {
    put(file);
    assert.throws(snapshot, /Unexpected archive entry/);
    rmSync(join(dir, file));
  }
  for (const name of ['result.json', 'shards/core-1', 'browsers']) {
    const file = join(dir, name);
    const saved = join(scratch(t), 'saved');
    renameSync(file, saved);
    assert.throws(snapshot, /Missing archive files/);
    symlinkSync(saved, file);
    assert.throws(snapshot, /Expected .*archive/);
    rmSync(file);
    renameSync(saved, file);
  }
  writeFileSync(join(dir, 'summary.md'), 'changed during replay');
  assert.notDeepEqual(snapshot(), first);
});

test('only long runs include the stability receipt and regular raw evidence', t => {
  const dir = scratch(t);
  const put = fixture(dir);
  const snapshot = () => archiveSnapshot(dir, true);
  assert.throws(snapshot, /Missing archive files/);
  put('stability/stability.json');
  for (const file of ['children.json', 'observer.ndjson', 'samples.ndjson', 'parallel.json',
    'lifecycle.json', 'round-0.json', 'round-1.json']) put('stability/raw/' + file);
  assert.equal(snapshot().scope, 'evidence');
  assert.throws(() => archiveSnapshot(dir, false));
  put('stability/raw/round-01.json');
  assert.throws(snapshot, /Unexpected archive entry/);
});

test('staging checks every evidence entry without treating the runner checkout as a ZIP', t => {
  const root = scratch(t);
  const dir = join(root, 'artifacts', 'ci');
  const put = fixture(dir);
  mkdirSync(join(root, 'artifacts', 'core'));
  writeFileSync(join(root, 'README.md'), 'checkout');
  assert.equal(stagedSnapshot(dir, false).scope, 'evidence');
  assert.throws(() => archiveSnapshot(dir, false));
  put('other.tgz');
  assert.throws(() => stagedSnapshot(dir, false), /Unexpected archive entry/);
  rmSync(join(dir, 'other.tgz'));
  const saved = join(scratch(t), 'artifacts');
  renameSync(dirname(dir), saved);
  symlinkSync(saved, dirname(dir));
  assert.throws(() => stagedSnapshot(dir, false), /Expected staging directory/);
});

test('baseline rechecks the exact Git test changes and input hashes despite a fresh step digest', t => {
  const dir = scratch(t);
  const info = { ...baselineInputs(), checkedAt: new Date().toISOString(),
    python: 'Python 3.11.18', npm: '11.21.3', platform: 'linux', arch: 'x64' };
  const check = verify(dir, info.head, '1', '1').baseline;
  const validate = row => {
    const data = JSON.stringify(row);
    writeFileSync(join(dir, 'baseline.json'), data);
    return check({ sha256: sha(data) });
  };
  assert.deepEqual(validate(info).changedTests, info.changedTests);
  for (const end of ['\n', '\r\n']) {
    const text = JSON.stringify(info, null, 2).replaceAll('\n', end) + end;
    writeFileSync(join(dir, 'baseline.json'), text);
    const record = check({ sha256: sha(text) });
    assert.deepEqual(record, { ...info, reportSha256: sha(text) });
  }
  const original = JSON.stringify(info);
  for (const suffix of ['.0', 'e0']) {
    const text = original.replace('"testFiles":' + info.testFiles, '$&' + suffix);
    assert.notEqual(text, original);
    writeFileSync(join(dir, 'baseline.json'), text);
    assert.throws(() => check({ sha256: sha(text) }), /integer/);
  }
  const { changedTests: changes, sha256 } = info;
  assert.ok(changes.length > 1);
  for (const changedTests of [[], changes.slice(1), changes.toReversed(), [...changes, changes[0]], ['A\ttests/missing']]) {
    assert.throws(() => validate({ ...info, changedTests }), /Baseline differs/);
  }
  assert.throws(() => validate({ ...info, sha256: { ...sha256, extra: sha('') } }), /Baseline differs/);
  assert.throws(() => validate({ ...info, extra: true }), /Baseline differs/);
});
