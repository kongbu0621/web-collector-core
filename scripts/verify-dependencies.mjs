// Validate the resolved inventory offline, including optional packages for other platforms.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { browserInventory, json, noticesFor, verifyTree } from './dependency-inventory.mjs';
import { noticesByIntegrity } from './dependency-notices.mjs';
import { platformOmissions } from './consumer-resolution.mjs';
import { decodeJson } from './install-browsers.mjs';

const pkg = json('package.json');
assert.equal(pkg.private, true);
const bytes = readFileSync('package-lock.json');
const lock = decodeJson(bytes, 'package-lock.json');
// The inspected directory may be a separate installation. Use the reviewed
// checkout for the archive identities and the inspected lock for placement.
const source = readFileSync(new URL('../package-lock.json', import.meta.url));
const approved = noticesByIntegrity({ source, lock: JSON.parse(source) }, new URL('../docs/evidence/', import.meta.url));
const omitted = platformOmissions(new Map(Object.entries(lock.packages)), process.platform + '-' + process.arch);
const packages = [], declarations = {};
for (const { path, version, license, installed, integrity } of verifyTree('.', lock, pkg)) {
  if (approved.has(integrity) || omitted.has(path))
    assert.equal(installed, !omitted.has(path), 'Different optional platform packages: ' + path);
  const notices = installed ? noticesFor(path) : [];
  if (installed && approved.has(integrity)) assert.deepEqual(notices, approved.get(integrity), 'Installed notices: ' + path);
  declarations[license] = (declarations[license] ?? 0) + 1;
  packages.push({path, version, license, installed, notices});
}
const scoped = packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p=>p.path);
console.log(JSON.stringify({version:pkg.version, platform:process.platform, architecture:process.arch,
  lock_sha256:createHash('sha256').update(bytes).digest('hex'), ...await browserInventory('browsers.lock.json'),
  dependency_count:packages.length, installed:packages.filter(p=>p.installed).length, declarations,
  explicit_review:scoped, status:'INVENTORY_VERIFIED', redistribution_clearance:'NOT_ASSESSED', packages},null,2));
