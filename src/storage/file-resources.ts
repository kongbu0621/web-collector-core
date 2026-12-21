import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { CollectorError } from '../contracts/errors.js';
import { ResourceScope } from '../core/resource-scope.js';
import { onceAsync } from '../core/lifecycle.js';
import { decideCleanup } from '../core/cleanup-decision.js';

export async function closeFile(file: FileHandle): Promise<void> {
  try { await file.close(); }
  catch { throw new CollectorError('STORAGE_ERROR', 'storage', 'Cannot close a local file handle.'); }
}
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return; // Node does not provide Windows directory fsync.
  const owner = new ResourceScope(); let primary: unknown;
  try {
    const dir = await owner.acquire('directory', () => open(path, constants.O_RDONLY | constants.O_DIRECTORY), closeFile);
    await dir.sync();
  } catch (error) { primary = error; throw error; }
  finally {
    const failures = await owner.close();
    // Preserve ordinary filesystem errors (including ENOENT) unless cleanup
    // itself fails. Callers use those codes to distinguish absent state.
    if (failures.length) throw decideCleanup(primary, failures)!;
  }
}

export function sameFile(expected: BigIntStats, actual: BigIntStats): boolean {
  return actual.isFile() && expected.dev === actual.dev && expected.ino === actual.ino;
}

function changedFile(): CollectorError {
  return new CollectorError('STORAGE_ERROR', 'storage', 'A local file changed during a storage operation.');
}

export async function singleFileState(path: string): Promise<BigIntStats | undefined> {
  try {
    const value = await lstat(path, {bigint:true});
    if (!value.isFile() || value.nlink !== 1n) throw changedFile();
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function unchanged(before: BigIntStats | undefined, current: BigIntStats | undefined): boolean {
  if (!before || !current) return before === current;
  return sameFile(before, current) && before.size === current.size &&
    before.mtimeNs === current.mtimeNs && before.ctimeNs === current.ctimeNs;
}

// Recheck the revision (including expected absence) without yielding before
// a rename, removal or ownership transfer. Exports can have two names.
export function assertFileRevision(path: string, expected: BigIntStats | undefined, links = 1n): void {
  let current: BigIntStats | undefined;
  try { current = lstatSync(path, { bigint: true, throwIfNoEntry: false }); }
  catch { throw changedFile(); }
  if ((current && current.nlink !== links) || !unchanged(expected, current)) throw changedFile();
}

// A caller that read the destination earlier may require that same file
// (or its continued absence) across multiple publications under one lock.
export interface FileRevision { current: BigIntStats | undefined }

async function readDigest(file: FileHandle, bytes: number, start = 0, retryForRemoval = false): Promise<string> {
  const actual = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(65536, bytes));
  let offset = 0;
  while (offset < bytes) {
    const length = Math.min(chunk.length, bytes - offset);
    let count: number;
    try {
      // A failed verification read disallows publication. For cleanup only,
      // make one independent positional pass on the same still-open handle.
      count = retryForRemoval
        ? (await file.readv([chunk.subarray(0, length)], start + offset)).bytesRead
        : (await file.read(chunk, 0, length, start + offset)).bytesRead;
    }
    catch { throw new CollectorError('STORAGE_ERROR', 'storage', 'Cannot verify a local file write.'); }
    if (!Number.isSafeInteger(count) || count <= 0 || count > length) throw changedFile();
    actual.update(chunk.subarray(0, count));
    offset += count;
  }
  return actual.digest('hex');
}

// File metadata alone cannot detect a change made before the first stat
// after a write. Hash the intended bytes as they arrive, including each
// line of a streamed rebuild, then reread just this write's range.
export class CheckedWriter {
  private expected = createHash('sha256');
  private bytes = 0;
  private interrupted?: { data: string | Uint8Array; digest?: string };
  constructor(private readonly file: FileHandle) {}

  // Export needs the digest before sync. Keep the prefix available in case
  // sync fails and cleanup must still verify the interrupted write.
  get sha256(): string { return this.expected.copy().digest('hex'); }

  async writeFile(data: string | Uint8Array): Promise<void> {
    if (this.interrupted) throw changedFile();
    const size = Buffer.byteLength(data);
    // Keep the completed prefix until the write succeeds. Strings cannot
    // change across await. Hash a mutable buffer before handing it to fs.
    const next = typeof data === 'string' ? undefined : this.expected.copy().update(data);
    try { await this.file.writeFile(data); }
    catch (error) {
      this.interrupted = { data, digest: next?.digest('hex') };
      throw error;
    }
    this.expected = next ?? this.expected.update(data);
    this.bytes += size;
  }

  async temporaryState(): Promise<BigIntStats> {
    const current = await this.file.stat({ bigint: true });
    if (this.interrupted || current.size !== BigInt(this.bytes)) throw changedFile();
    return current;
  }

  // A failed write may leave a prefix of its last chunk. The same inode
  // can also contain another writer's bytes before our first post-write
  // stat. Only authorize removal after checking the whole observed prefix.
  async rollbackState(written?: BigIntStats): Promise<BigIntStats> {
    const current = await this.file.stat({ bigint: true });
    if (written && !unchanged(written, current)) throw changedFile();
    const partial = current.size - BigInt(this.bytes);
    if (partial < 0n) throw changedFile();
    if (partial > 0n) {
      if (!this.interrupted) throw changedFile();
      const { data, digest } = this.interrupted;
      const chunk = typeof data === 'string' ? Buffer.from(data) : data;
      if (partial > BigInt(chunk.byteLength) ||
          (digest && this.expected.copy().update(chunk).digest('hex') !== digest)) throw changedFile();
      this.expected.update(chunk.subarray(0, Number(partial)));
      this.bytes += Number(partial);
    }
    await this.verify(current);
    return current;
  }

  async verify(written: BigIntStats, start = 0n, onReadFailure?: (sha256: string) => void): Promise<string> {
    if (written.size > Number.MAX_SAFE_INTEGER || written.size !== start + BigInt(this.bytes)) throw changedFile();
    const sha256 = this.expected.digest('hex');
    let actual: string;
    try { actual = await readDigest(this.file, this.bytes, Number(start)); }
    catch (error) { onReadFailure?.(sha256); throw error; }
    if (actual !== sha256) throw changedFile();
    return sha256;
  }
}

// Rename can change ctime. Before accepting the first revision observed
// under the final name, compare its bytes with the verified write as well.
async function verifyPublishedFile(path: string, published: BigIntStats, sha256: string): Promise<void> {
  const scope = new ResourceScope();
  let primary: unknown;
  try {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const reader = await scope.acquire('published-reader', () => open(path, flags), closeFile);
    const current = await reader.stat({ bigint: true });
    if (current.nlink !== 1n || !unchanged(published, current) ||
        await readDigest(reader, Number(current.size)) !== sha256) throw changedFile();
  } catch (error) {
    primary = error instanceof CollectorError && error.code === 'STORAGE_ERROR' ? error :
      new CollectorError('STORAGE_ERROR', 'storage', 'Cannot verify a published local file.');
    throw primary;
  } finally {
    const failures = await scope.close();
    if (failures.length) throw decideCleanup(primary, failures)!;
  }
}

type WriteContents = (writer: Pick<CheckedWriter, 'writeFile'>) => Promise<void>;

/** One exclusive temporary path. Rename transfers its ownership only after
 * success; a failed close still reaches unlink. No persistent target rollback.
 * Hard-link exports have a different publication contract and do not use this. */
async function writeOwnedFile(path: string, destination: string | undefined, write: WriteContents,
  revision?: FileRevision, beforePublish?: () => Promise<void>, beforeRename?: () => undefined): Promise<string> {
  const previous = destination === undefined ? undefined : await singleFileState(destination);
  if (revision && !unchanged(revision.current, previous)) throw changedFile();
  const owner = new ResourceScope(); let file: FileHandle | undefined, owned: BigIntStats | undefined, primary: unknown;
  const close = onceAsync(async () => { if (file) await closeFile(file); });
  owner.defer('temporary-path', async () => {
    if (!owned) return;
    try {
      // Another writer can change the file in place after close. Keep its
      // bytes even if the device and inode still match our original handle.
      if (!unchanged(owned, await lstat(path, {bigint:true}))) throw changedFile();
      assertFileRevision(path, owned);
      await unlink(path);
    }
    catch (error) {
      // An already absent temporary needs no rollback. A successful write
      // probe, however, must demonstrate that it can remove its own file.
      if (destination === undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new CollectorError('STORAGE_ERROR', 'storage', 'Cannot remove an owned temporary file.');
      return;
    }
    // A failed publication never reaches the post-rename directory sync.
    // Flush the removal before returning the failure. An ENOENT here is a
    // sync failure, not a missing temporary. The write probe syncs its root
    // separately on success.
    if (destination !== undefined || primary !== undefined) {
      try { await syncDirectory(dirname(path)); }
      catch { throw new CollectorError('STORAGE_ERROR', 'storage', 'Cannot sync a temporary file removal.'); }
    }
  }, 20);
  try {
    file = await owner.acquire('temporary-handle', async () => {
      const acquired = await open(path, 'wx+', 0o600); file = acquired; return acquired;
    }, () => close(), 10);
    const handle = file, writer = new CheckedWriter(handle);
    let written: BigIntStats | undefined;
    try {
      const created = await writer.temporaryState();
      if (!created.isFile() || created.nlink !== 1n) throw changedFile();
      await write(writer);
      written = await writer.temporaryState();
      await handle.sync();
    } catch (error) {
      // Even an unsuccessful write can change the file. Capture its final
      // state through the still-open handle solely for cleanup.
      owner.defer('temporary-identity', async () => {
        try { owned = await writer.rollbackState(written); }
        catch { throw changedFile(); }
      }, 0);
      throw error;
    }
    // Never mark a file as removable on size alone. An unreadable file may
    // be checked once more for removal. A digest mismatch is conclusive.
    const revisionBeforeSync = written;
    const sha256 = await writer.verify(written, 0n, expected => {
      owner.defer('temporary-readback', async () => {
        if (await readDigest(handle, Number(revisionBeforeSync.size), 0, true) !== expected) throw changedFile();
        owned = revisionBeforeSync;
      }, 0);
    });
    owned = written;
    await close();
    if (destination !== undefined) {
      if (!unchanged(previous, await singleFileState(destination)) ||
          !unchanged(written, await singleFileState(path))) throw changedFile();
      // Check external state after the last asynchronous file lookup. The
      // synchronous revision checks below still cover changes during this work.
      if (beforePublish) await beforePublish();
      // The async checks above may themselves have observed a stop or a
      // lock change. Keep the final decision synchronous with issuing rename.
      beforeRename?.();
      assertFileRevision(path, written);
      assertFileRevision(destination, previous);
      await rename(path, destination); owned = undefined;
      // Rename can change ctime. Establish its new value before directory
      // sync so that a later change cannot become our own file revision.
      let published: BigIntStats;
      try {
        const current = await singleFileState(destination);
        if (!current || !sameFile(written, current) || current.size !== written.size ||
            current.mtimeNs !== written.mtimeNs || current.mode !== written.mode ||
            current.uid !== written.uid || current.gid !== written.gid) throw changedFile();
        published = current;
      } catch (error) {
        // The rename already happened. Still flush it, even if stat failed.
        owner.defer('published-directory', () => syncDirectory(dirname(destination)));
        throw error;
      }
      const confirm = async () => {
        if (!unchanged(published, await singleFileState(destination))) throw changedFile();
        await verifyPublishedFile(destination, published, sha256);
        assertFileRevision(destination, published);
        if (revision) revision.current = published;
      };
      try { await syncDirectory(dirname(destination)); }
      catch (error) {
        // Rename has already transferred ownership. Preserve the sync error
        // while identifying the file for a later retry or invalidation.
        if (revision) owner.defer('published-state', confirm);
        throw error;
      }
      await confirm();
    }
    return sha256;
  } catch (error) { primary = error; throw error; }
  finally { const failures = await owner.close(); if (failures.length) throw decideCleanup(primary, failures)!; }
}
export function writeAtomicFile(temporary: string, destination: string, write: WriteContents,
  revision?: FileRevision, beforePublish?: () => Promise<void>, beforeRename?: () => undefined): Promise<string> {
  return writeOwnedFile(temporary, destination, write, revision, beforePublish, beforeRename);
}
export async function probeWritableFile(path: string): Promise<void> {
  await writeOwnedFile(path, undefined, file => file.writeFile('probe'));
}
