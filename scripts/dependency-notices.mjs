// Offline archive references shared by installation and CI replay.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkPortableResolution, resolutionContext } from './consumer-resolution.mjs';
import { checkDeclarations } from './dependency-inventory.mjs';
import { decodeJson } from './install-browsers.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const npmNoticePins = Object.freeze({
  'v01-npm-notices.json': '333323bba6eb0382e0758baac813d2916328815dfc4fdffe93a4fb94d443f111',
  'v01-consumer-notices.json': '4514ca7e40f6bce64921f3fe062db8604790898d0ef1c2f9f8be31bc9589ce2c',
});

export function checkNotices(files) {
  assert.ok(Array.isArray(files));
  let previous = '';
  for (const file of files) {
    assert.deepEqual(Object.keys(file).sort(), ['name', 'sha256']);
    const { name, sha256 } = file;
    assert.ok(name > previous && !name.includes('\0') && !name.startsWith('node_modules/'), 'Invalid notice order or path');
    previous = name;
    assert.ok(name.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\')));
    assert.match(name.split('/').at(-1), /^(?:licen[cs]e|notice|copyright|copying|attribution|third[_. -]party)(?:[. _-]|$)/i);
    assert.match(sha256, /^[a-f0-9]{64}$/);
  }
}

export function sourceNotices(lock, directory) {
  const archive = decodeJson(reviewedNotices('v01-npm-notices.json', directory), 'npm notices', false);
  assert.equal(archive.lock_sha256, sha(lock));
  assert.deepEqual(Object.keys(archive.packages).sort(), Object.keys(JSON.parse(lock).packages).filter(Boolean).sort());
  return archive;
}

// A partial run may have no candidate step. Check the bytes we actually parse.
function reviewedNotices(file, directory) {
  const bytes = readFileSync(directory ? new URL(file, directory) : 'docs/evidence/' + file);
  assert.equal(sha(bytes), npmNoticePins[file], 'Review the original archives for ' + file);
  return bytes;
}

export function checkConsumerNoticeIndex(catalog) {
  assert.deepEqual(Object.keys(catalog).sort(), ['differences', 'lock_sha256', 'manifests', 'packages', 'sourceOnly']);
  for (const index of [catalog.packages, catalog.manifests]) {
    assert.ok(index && typeof index === 'object' && !Array.isArray(index), 'Invalid consumer notice index');
  }
  assert.deepEqual(Object.keys(catalog.packages), catalog.differences.map(pin => pin.path));
  assert.deepEqual(Object.keys(catalog.manifests), Object.keys(catalog.packages));
  for (const [path, manifest] of Object.entries(catalog.manifests)) {
    checkDeclarations(path, manifest, { projected: true });
  }
  // review-archives.py retains the owner with [] when the archive has no
  // standalone notices. Missing owners and malformed lists are still errors.
  for (const files of Object.values(catalog.packages)) checkNotices(files);
}

export function readConsumerCatalog() {
  const bytes = reviewedNotices('v01-consumer-notices.json');
  const checkedAgainst = sha(bytes);
  const catalog = decodeJson(bytes, 'consumer notice inventory', false);
  const source = readFileSync('package-lock.json');
  assert.equal(catalog.lock_sha256, sha(source));
  checkConsumerNoticeIndex(catalog);
  const lock = decodeJson(source, 'source lock', false);
  const context = resolutionContext(lock, catalog);
  checkPortableResolution(catalog, context);
  return { catalog, checkedAgainst, source, ...context };
}

// The same archive can appear at several installation paths. Known bytes
// must match their original notices even if all copies changed together.
export function noticesByIntegrity({ lock, source, catalog }, directory) {
  const originals = sourceNotices(source, directory).packages;
  const files = new Map();
  function add(integrity, notices) {
    if (files.has(integrity)) assert.deepEqual(files.get(integrity), notices, 'Conflicting archive notices');
    else files.set(integrity, notices);
  }
  for (const [path, notices] of Object.entries(originals)) add(lock.packages[path].integrity, notices);
  for (const pin of catalog?.differences ?? []) add(pin.integrity, catalog.packages[pin.path]);
  return files;
}

export function checkInstalledNotices(inventory, notices, filesByIntegrity, previous = new Map()) {
  const installed = inventory.filter(row => row.installed);
  assert.ok(notices && typeof notices === 'object' && !Array.isArray(notices), 'Missing consumer notices');
  assert.deepEqual(Object.keys(notices).sort(), installed.map(row => row.path).sort(), 'Installed notice owners');
  const unreviewed = new Map();
  let noticeFiles = 0;
  for (const { path, integrity } of installed) {
    checkNotices(notices[path]);
    const files = filesByIntegrity.get(integrity) ?? previous.get(integrity) ?? unreviewed.get(integrity);
    if (files !== undefined) assert.deepEqual(notices[path], files, 'Installed notices: ' + path);
    else unreviewed.set(integrity, notices[path]);
    noticeFiles += notices[path].length;
  }
  // Failed jobs must not supply the reference for a later installation.
  for (const [integrity, files] of unreviewed) previous.set(integrity, structuredClone(files));
  return noticeFiles;
}
