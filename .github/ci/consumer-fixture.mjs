import { readFileSync } from 'node:fs';
import { consumerReport } from '../../scripts/dependency-inventory.mjs';

const lock = JSON.parse(readFileSync('package-lock.json'));
const catalog = JSON.parse(readFileSync('docs/evidence/v01-consumer-notices.json'));

// Keep the package graph intact while modelling a different transitive tarball.
export function changeMinimatch(rows) {
  const pin = rows.find(r => r.path === 'node_modules/minimatch');
  pin.version += '-test';
  pin.integrity = 'sha512-' + Buffer.alloc(64, 42).toString('base64');
}

export function installation(platform, change = () => {}) {
  const [os, cpu] = platform.split('-');
  const pins = { ...lock.packages };
  delete pins[''];
  for (const path of catalog.sourceOnly) delete pins[path];
  for (const delta of catalog.differences) pins[delta.path] = { ...delta, ...catalog.selectors?.[delta.path] };
  const rows = Object.entries(pins).map(([path, pin]) => ({
    path, version: pin.version, license: pin.license, integrity: pin.integrity,
    installed: (!pin.os || pin.os.includes(os)) && (!pin.cpu || pin.cpu.includes(cpu)) &&
      (!pin.libc || (os === 'linux' && pin.libc.includes('glibc'))),
  }));
  change(rows);
  return consumerReport(rows, lock);
}
