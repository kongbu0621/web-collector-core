import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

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
