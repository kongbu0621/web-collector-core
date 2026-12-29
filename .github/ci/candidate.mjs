import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha } from './evidence.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';

// Recompute from the original downloads with both review-archives.py and
// review-browser-archives.py before changing these reviewed catalogues.
export const reviewed = Object.freeze({
  'v01-npm-notices.json': '333323bba6eb0382e0758baac813d2916328815dfc4fdffe93a4fb94d443f111',
  'v01-consumer-notices.json': 'aa61433ab8d489dfa5bb5170aa1a81bef2f60dbd90d78683f14fe6f364353505',
  'v01-browser-notices.json': 'a487b0072e2502b2b77dab3c64fa270347e5ef831d9ef9b64b934dc067844efe',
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
  const content = new Map(), hashes = {};
  for (const file of materials) {
    const data = read(file);
    assert.ok(data.length > 0 && files.get(file) === data.length, 'Required package file ' + file);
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
  assert.equal(pkg.name, project.name);
  assert.equal(pkg.version, project.version);
  for (const field of ['name', 'version', 'license', 'dependencies', 'engines', 'bin'])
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
    const pin = json(platform === 'linux-x64' ? 'browsers.lock.json' : 'browser-locks/' + platform + '.json');
    assert.equal(pin.platform, platform);
    assert.deepEqual(Object.keys(pin.builds).sort(), ['camoufox', 'chromium-full', 'chromium-headless']);
    for (const [build, entry] of Object.entries(pin.builds)) {
      const rows = inventory.filter(r => r.build === build && r.platform === platform);
      assert.equal(rows.length, 1);
      const { sha256, notices } = rows[0];
      assert.equal(entry.archive_sha256, sha256, platform + '/' + build);
      browsers.push({ platform, build, version: entry.version, sha256, noticeFiles: Object.keys(notices).length });
    }
  }
  assert.equal(inventory.length, browsers.length);
  return { name: project.name, version: project.version, private: project.private, lock: sha(source), browsers, hashes };
}
