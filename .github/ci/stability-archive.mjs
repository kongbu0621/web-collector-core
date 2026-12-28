import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeJson } from '../../scripts/install-browsers.mjs';

// The Node writers emit one JSON.stringify line. The Python child supervisor
// uses the same compact form, with only integer and boolean values.
export function decodeLine(bytes, file) {
  const value = decodeJson(bytes, file, false);
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(value) + '\n')), 'Unexpected A29 encoding: ' + file);
  return value;
}

export function readRegular(path) {
  assert.ok(lstatSync(path).isFile(), 'Expected a regular A29 file');
  return readFileSync(path);
}

// record.mjs adds the receipt only after the producer has checked raw/.
export function rawDirectory(dir, archived) {
  const root = join(dir, 'stability');
  const raw = join(root, 'raw');
  assert.ok(lstatSync(root).isDirectory() && lstatSync(raw).isDirectory(), 'Expected A29 directories');
  const names = readdirSync(root).sort();
  assert.ok(names.length === (archived ? 2 : 1) && names[0] === 'raw' && (!archived || names[1] === 'stability.json'),
    'Unexpected A29 directory contents');
  return raw;
}

export function readReceipt(dir) {
  rawDirectory(dir, true);
  return readRegular(join(dir, 'stability', 'stability.json'));
}
