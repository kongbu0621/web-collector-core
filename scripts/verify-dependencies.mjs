// Validate the resolved inventory offline, including optional packages for other platforms.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { browserArtifacts, json, verifyTree } from './dependency-inventory.mjs';

const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const pkg = json('package.json');
assert.equal(pkg.private, true);
const packages = [], declarations = {};
for (const { path, version, license, installed } of verifyTree('.', json('package-lock.json'), pkg)) {
  const notices = [];
  if (installed) {
    for (const name of readdirSync(path).sort().filter(n=>/^(license|licence|notice|copyright|copying)(\.|$)/i.test(n))) {
      notices.push({name, sha256:sha(join(path,name))});
    }
  }
  declarations[license] = (declarations[license] ?? 0) + 1;
  packages.push({path, version, license, installed, notices});
}
const scoped = packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p=>p.path);
console.log(JSON.stringify({version:pkg.version, platform:process.platform, architecture:process.arch,
  lock_sha256:sha('package-lock.json'), browser_lock_sha256:sha('browsers.lock.json'),
  external_browser_artifacts:browserArtifacts(json('browsers.lock.json')),
  dependency_count:packages.length, installed:packages.filter(p=>p.installed).length, declarations,
  explicit_review:scoped, status:'INVENTORY_VERIFIED', redistribution_clearance:'NOT_ASSESSED', packages},null,2));
