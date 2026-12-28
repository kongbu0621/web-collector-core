import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { buildFiles, shards } from './core.mjs';

// Keep the successful archive in sync with the acceptance upload in v01-ci.yml.
function evidenceFiles(stability) {
  const { version } = JSON.parse(readFileSync('package.json'));
  const files = [
    'architecture.json', 'baseline.json', 'compatibility.json', 'consumer.json', 'dependencies.json',
    'pack.json', 'readonly.json', 'report-tests.tap', 'result.json', 'schemas.txt', 'summary.md',
    'web-collector-core-' + version + '.tgz', 'windows/windows.json',
    'browsers/browsers.json', 'browsers/network.json', 'browsers/results.tap', 'browsers/cases.ndjson',
  ];
  for (let i = 1; i <= shards; i++) {
    for (const name of ['files.json', 'cases.ndjson', 'results.tap']) files.push('shards/core-' + i + '/' + name);
  }
  if (stability) files.push('stability/stability.json', ...[
    'children.json', 'lifecycle.json', 'observer.ndjson', 'parallel.json', 'samples.ndjson', 'round-0.json'
  ].map(name => 'stability/raw/' + name));
  return files;
}

// A standalone evidence copy cannot attest to dist/ and schemas/ in the ZIP.
// Never fall back to that scope when a complete archive is missing either tree.
export function archiveSnapshot(directory, stability) {
  const dir = resolve(directory);
  const complete = basename(dir) === 'ci' && basename(dirname(dir)) === 'artifacts';
  return snapshot(dir, stability, complete);
}

// The runner keeps artifacts/ci inside the checkout. Its parent also contains
// unrelated jobs' workspaces, so only inventory the staged evidence here.
export function stagedSnapshot(dir, stability) {
  assert.ok(lstatSync(dirname(dir)).isDirectory(), 'Expected staging directory');
  return snapshot(dir, stability, false);
}

function snapshot(dir, stability, complete) {
  const root = complete ? dirname(dirname(dir)) : dir;
  const prefix = complete ? 'artifacts/ci/' : '';
  const files = new Set(evidenceFiles(stability).map(file => prefix + file));
  if (complete) {
    for (const file of buildFiles()) files.add(file);
    for (const name of readdirSync('schemas')) files.add('schemas/' + name);
  }
  const directories = new Set(['']);
  for (const file of files) {
    for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) directories.add(file.slice(0, i));
  }
  const entries = walk(root, directories, (name, path) => {
    // stability.mjs replays the observer and requires the exact number of rounds.
    const round = stability && name.startsWith(prefix) && /^stability\/raw\/round-[1-9]\d*\.json$/.test(name.slice(prefix.length));
    assert.ok(files.delete(name) || round, 'Unexpected archive entry: ' + path);
    if (complete && !name.startsWith(prefix)) {
      assert.ok(readFileSync(path).equals(readFileSync(name)), 'Archived file differs from checkout: ' + name);
    }
  });
  assert.deepEqual([...files], [], 'Missing archive files');
  return { scope: complete ? 'complete' : 'evidence', entries };
}

// Interrupted jobs can leave partial outputs. Inventory what is present
// without following links, even if the package or build is unavailable.
export function diagnosticSnapshot(dir) {
  assert.ok(lstatSync(dirname(dir)).isDirectory(), 'Expected staging directory');
  return walk(dir);
}

function walk(root, directories, checkFile) {
  const entries = [];
  function visit(name) {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    entries.push([name, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]);
    if (directories ? directories.has(name) : !name || stat.isDirectory()) {
      assert.ok(stat.isDirectory(), 'Expected archive directory: ' + path);
      for (const child of readdirSync(path).sort()) visit(name ? name + '/' + child : child);
      return;
    }
    assert.ok(stat.isFile(), 'Expected regular archive file: ' + path);
    checkFile?.(name, path);
  }
  visit('');
  return entries;
}
