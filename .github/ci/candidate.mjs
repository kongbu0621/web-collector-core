import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha } from './evidence.mjs';
import { checkManifest } from '../../scripts/dependency-inventory.mjs';
import { npmNoticePins } from '../../scripts/dependency-notices.mjs';
import { decodeJson, validateBuild } from '../../scripts/install-browsers.mjs';

// Recompute from the original downloads with both review-archives.py and
// review-browser-archives.py before changing these reviewed catalogues.
export const reviewed = Object.freeze({
  ...npmNoticePins,
  'v01-browser-notices.json': '0a5cbdc8a082128cc7738fe21e4f3e22f13dada10d9b76bd9fdb197ca2bf71b8',
});

export const materials = [
  'README.md', 'LICENSE', 'package.json', 'scripts/install-browsers.mjs',
  'examples/request.json', 'examples/source.json', 'examples/local-demo.mjs', 'examples/local-browser-demo.mjs',
  'examples/adapters/mixed-pages.mjs', 'examples/local-adapter-demo.mjs', 'examples/local-feed-demo.mjs',
  'examples/local-pagination-demo.mjs', 'examples/local-cleanup-demo.mjs', 'examples/python-consumer.py',
  'docs/requirements-v0.1.md', 'docs/v01-validation.md', 'docs/v01-matrix.md', 'docs/v01-operations.md',
  'docs/v01-retention.md', 'docs/v01-ci.md', 'docs/v01-distribution.md', 'docs/v01-candidate.md',
  'browsers.lock.json', 'browser-locks/win32-x64.json', 'browser-locks/linux-arm64.json',
  ...Object.keys(reviewed).map(f => 'docs/evidence/' + f),
];

// The consumer validator separately reproduces the pack manifest and
// compares the tarball bytes. This check also requires the release materials.
export function candidate(pkg, read = readFileSync) {
  const files = new Map(pkg.files.map(f => [f.path, f.size]));
  assert.equal(files.size, pkg.files.length);
  const result = checkoutCandidate(read, files);
  assert.equal(pkg.name, result.name);
  assert.equal(pkg.version, result.version);
  return result;
}

// Summary validation can re-read the checkout independently of pack.json.
export function checkoutCandidate(read = readFileSync, files) {
  const content = new Map(), hashes = {};
  for (const file of materials) {
    const data = read(file);
    assert.ok(data.length > 0, 'Empty package file ' + file);
    if (files) assert.equal(files.get(file), data.length, 'Required package file ' + file);
    hashes[file] = sha(data);
    content.set(file, data);
  }
  const json = file => decodeJson(content.get(file), file, false);
  const project = json('package.json');
  const source = read('package-lock.json');
  const lock = decodeJson(source, 'source lock', false);
  assert.equal(project.name, 'web-collector-core');
  assert.equal(project.private, true);
  assert.equal(project.license, 'MIT');
  checkManifest(project.name, lock.packages[''], project);
  for (const field of ['name', 'version', 'license', 'devDependencies', 'engines', 'bin'])
    assert.deepEqual(lock.packages[''][field], project[field], field);
  assert.equal(lock.version, project.version);
  assert.equal(lock.name, project.name);
  for (const [file, pin] of Object.entries(reviewed))
    assert.equal(hashes['docs/evidence/' + file], pin, 'Review the original archives for ' + file);
  for (const name of ['npm', 'consumer'])
    assert.equal(json('docs/evidence/v01-' + name + '-notices.json').lock_sha256, sha(source));
  const inventory = json('docs/evidence/v01-browser-notices.json');
  const browsers = [];
  for (const platform of ['linux-x64', 'win32-x64', 'linux-arm64']) {
    const file = platform === 'linux-x64' ? 'browsers.lock.json' : 'browser-locks/' + platform + '.json';
    const pin = json(file);
    assert.equal(pin.platform, platform);
    assert.deepEqual(Object.keys(pin.builds).sort(), ['camoufox', 'chromium-full', 'chromium-headless']);
    for (const [build, entry] of Object.entries(pin.builds)) {
      const rows = inventory.filter(r => r.build === build && r.platform === platform);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].lock_sha256, hashes[file], 'Review browser lock ' + platform);
      validateBuild(pin, build);
      const { sha256, notices } = rows[0];
      assert.equal(entry.archive_sha256, sha256, platform + '/' + build);
      browsers.push({ platform, build, version: entry.version, sha256, noticeFiles: Object.keys(notices).length });
    }
  }
  assert.equal(inventory.length, browsers.length);
  return { name: project.name, version: project.version, private: project.private, lock: sha(source), browsers, hashes };
}
