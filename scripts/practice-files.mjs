import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';

function sameFile(expected, actual) {
  assert.ok(actual.isFile() && expected.dev === actual.dev && expected.ino === actual.ino &&
    expected.size === actual.size && expected.mtimeNs === actual.mtimeNs && expected.ctimeNs === actual.ctimeNs);
}

// Replay spans several runs. Keep the original identities until all of
// them have been checked, including files consumed by SQLite separately.
export class PracticeFiles {
  #files = new Map();
  #directories = new Map();

  // A renamed directory reached through a new link still exposes the very
  // same files. Keep the directory identity too. Live collection adds files,
  // so pin the run listing only once the last trial has been reviewed.
  trackDirectory(path, entries) {
    const current = lstatSync(path, { bigint: true });
    assert.ok(current.isDirectory(), 'Expected practice evidence directory');
    const original = this.#directories.get(path) ?? { dev: current.dev, ino: current.ino };
    assert.ok(original.dev === current.dev && original.ino === current.ino, 'Practice evidence directory changed');
    if (entries !== undefined) {
      assert.equal(original.entries, undefined);
      original.entries = entries.toSorted();
    }
    if (original.entries) assert.deepEqual(readdirSync(path).sort(), original.entries, 'Practice runs changed');
    this.#directories.set(path, original);
  }

  track(path) {
    const info = lstatSync(path, { bigint: true });
    assert.ok(info.isFile());
    if (this.#files.has(path)) sameFile(this.#files.get(path), info);
    else this.#files.set(path, info);
    return info;
  }

  read(path, limit = Number.MAX_SAFE_INTEGER) {
    const info = this.track(path);
    assert.ok(info.size <= limit);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      sameFile(info, fstatSync(fd, { bigint: true }));
      const bytes = readFileSync(fd);
      assert.equal(BigInt(bytes.length), info.size);
      sameFile(info, fstatSync(fd, { bigint: true }));
      sameFile(info, lstatSync(path, { bigint: true }));
      return bytes;
    } finally { closeSync(fd); }
  }

  recheck() {
    for (const path of this.#directories.keys()) this.trackDirectory(path);
    for (const [path, info] of this.#files) sameFile(info, lstatSync(path, { bigint: true }));
  }
}
