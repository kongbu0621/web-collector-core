// Validate the resolved inventory offline, including optional packages for other platforms.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { browserInventory, json, noticesFor, verifyTree } from './dependency-inventory.mjs';

const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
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
