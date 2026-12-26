// Validate the resolved inventory offline, including optional packages for other platforms.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { browserInventory, json, verifyTree } from './dependency-inventory.mjs';

const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const noticeName = /^(?:licen[cs]e|notice|copyright|copying|attribution|third[_. -]party)(?:[. _-]|$)/i;
function noticesFor(root) {
  const files = [];
  function walk(prefix) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) walk(path + '/');
      else if (noticeName.test(entry.name)) {
        assert.ok(entry.isFile() && !path.includes('\\'), 'Invalid installed notice');
        files.push(path);
      }
    }
  }
  walk('');
  return files.sort().map(name => ({ name, sha256: sha(join(root, name)) }));
}
const pkg = json('package.json');
assert.equal(pkg.private, true);
const packages = [], declarations = {};
for (const { path, version, license, installed } of verifyTree('.', json('package-lock.json'), pkg)) {
  const notices = installed ? noticesFor(path) : [];
  declarations[license] = (declarations[license] ?? 0) + 1;
  packages.push({path, version, license, installed, notices});
}
const scoped = packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p=>p.path);
console.log(JSON.stringify({version:pkg.version, platform:process.platform, architecture:process.arch,
  lock_sha256:sha('package-lock.json'), ...await browserInventory('browsers.lock.json'),
  dependency_count:packages.length, installed:packages.filter(p=>p.installed).length, declarations,
  explicit_review:scoped, status:'INVENTORY_VERIFIED', redistribution_clearance:'NOT_ASSESSED', packages},null,2));
