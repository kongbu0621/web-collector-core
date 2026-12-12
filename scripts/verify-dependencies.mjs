// Validate the resolved inventory offline, including optional packages for other platforms.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const json = path => JSON.parse(readFileSync(path,'utf8'));
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const pkg = json('package.json'), lock = json('package-lock.json'), root = lock.packages[''];
assert.equal(root.version, pkg.version);
assert.equal(lock.version, pkg.version);
assert.equal(pkg.private, true);
for (const section of ['dependencies','devDependencies']) {
  assert.deepEqual(root[section], pkg[section]);
  for (const [name,version] of Object.entries(pkg[section])) {
    assert.equal(lock.packages['node_modules/' + name].version, version);
    assert.equal(json(join('node_modules',name,'package.json')).version, version);
  }
}
const packages = [], declarations = {};
for (const [path, entry] of Object.entries(lock.packages)) {
  if (!path) continue;
  assert.ok(entry.version && entry.license && /^sha512-/.test(entry.integrity), path);
  assert.equal(new URL(entry.resolved).protocol, 'https:');
  const actual = join(path,'package.json'), installed = existsSync(actual);
  const notices = [];
  if (installed) {
    const local = json(actual);
    assert.equal(local.version, entry.version, path);
    if (local.license) assert.deepEqual(local.license, entry.license, path);
    for (const name of readdirSync(path).sort().filter(n=>/^(license|licence|notice|copyright|copying)(\.|$)/i.test(n))) {
      notices.push({name, sha256:sha(join(path,name))});
    }
  } else assert.ok(entry.optional, 'Missing non-optional ' + path);
  declarations[entry.license] = (declarations[entry.license] ?? 0) + 1;
  packages.push({path, version:entry.version, license:entry.license, installed, notices});
}
const browsers = json('browsers.lock.json');
const scoped = packages.filter(p => /AGPL|^CC-BY|^MPL-/.test(p.license)).map(p=>p.path);
console.log(JSON.stringify({version:pkg.version, platform:process.platform, architecture:process.arch,
  lock_sha256:sha('package-lock.json'), browser_lock_sha256:sha('browsers.lock.json'),
  external_browser_artifacts:Object.entries(browsers.builds).map(([name,b])=>({name,version:b.version,sha256:b.archive_sha256})),
  dependency_count:packages.length, installed:packages.filter(p=>p.installed).length, declarations,
  explicit_review:scoped, status:'INVENTORY_VERIFIED', redistribution_clearance:'NOT_ASSESSED', packages},null,2));
