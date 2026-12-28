import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { authority, publicReceipt, validateReceipt, verifyReceipt } from '../.github/ci/a07.mjs';

// Called after offline replay. Validate the projection before opening the key,
// then recheck the actual token with a fresh clock and the pinned public key.
export function signReceipt(result, pin, keyPath, recheck) {
  const card = publicReceipt(result, pin);
  const expected = () => ({ ...result.inputs, integrity: result.inputs.package.integrity, checkedAt: new Date().toISOString() });
  recheck();
  validateReceipt(card, expected());
  const body = Buffer.from(JSON.stringify(card));
  const reviewer = authority();
  const key = readReviewKey(keyPath);
  assert.ok(createPublicKey(key).equals(reviewer));
  const signature = sign(null, body, key);
  const token = body.toString('base64url') + '.' + signature.toString('base64url');
  // Include the final candidate and evidence checks in the freshness window.
  recheck();
  verifyReceipt(token, expected());
  return token;
}

// Called only after private replay. Check the opened file as well as the
// supplied path. O_NOFOLLOW alone does not cover links in parent directories.
export function readReviewKey(path) {
  assert.equal(process.platform, 'linux');
  assert.ok(isAbsolute(path));
  const location = resolve(path);
  const checkout = realpathSync.native('.') + sep;
  assert.ok(!location.startsWith(checkout));
  const inspect = () => {
    assert.ok(realpathSync.native(path) === location);
    const info = lstatSync(location, { bigint: true });
    assert.ok(info.isFile() && info.uid === BigInt(process.getuid()) && info.nlink === 1n &&
      (info.mode & 0o7777n) === 0o600n && info.size > 0n && info.size < 4096n);
    return info;
  };
  const original = inspect();
  const same = info => {
    assert.ok(['dev', 'ino', 'ctimeNs', 'mtimeNs', 'size', 'mode', 'uid', 'nlink']
      .every(field => info[field] === original[field]));
  };
  const bytes = Buffer.alloc(Number(original.size));
  const fd = openSync(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    same(fstatSync(fd, { bigint: true }));
    assert.equal(readSync(fd, bytes), bytes.length);
    same(fstatSync(fd, { bigint: true }));
    same(inspect());
    const key = createPrivateKey(bytes);
    assert.equal(key.asymmetricKeyType, 'ed25519');
    return key;
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}
