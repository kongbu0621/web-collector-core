import { open, lstat, mkdir, unlink, link, type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { onceAsync } from '../core/lifecycle.js';
import { assertFileRevision, CheckedWriter, closeFile, sameFile, syncDirectory, unchanged } from './file-resources.js';
import { assertDirectory, StorageOwner, storageFailure } from './storage-owner.js';
import { checkAbort } from '../contracts/errors.js';

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function acquireHandle(owner: StorageOwner, name: string, acquire: () => Promise<FileHandle>) {
  return owner.resources.acquire(name, async () => {
    const file = await acquire();
    return { file, close: onceAsync(() => closeFile(file)) };
  }, handle => handle.close(), 10);
}

async function verifyDigest(file: FileHandle, bytes: number, sha256: string, signal?: AbortSignal) {
  const digest = createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(bytes, 128 * 1024));
  let offset = 0;
  while (offset < bytes) {
    if (signal) checkAbort(signal);
    const length = Math.min(buffer.length, bytes - offset);
    const { bytesRead } = await file.read(buffer, 0, length, offset);
    if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > length) throw storageFailure();
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (digest.digest('hex') !== sha256) throw storageFailure();
}

// Keep each directory alive until both names have been released. A new
// directory at the same path cannot take over an in-progress export.
async function exportDirectory(owner: StorageOwner, root: string, runId: string) {
  const directories = new Map<string, BigIntStats>();
  const check = () => {
    try { for (const [path, expected] of directories) assertDirectory(path, expected); }
    catch { throw storageFailure(); }
  };
  let path = root, handle: FileHandle | undefined;
  for (const segment of ['exports', runId]) {
    const parent = path;
    path = join(parent, segment);
    await mkdir(path, { recursive: true, mode: 0o700 });
    const identity = await lstat(path, { bigint: true });
    if (!identity.isDirectory()) throw storageFailure();
    directories.set(path, identity);
    if (process.platform !== 'win32') {
      handle = await owner.resources.acquire('export-directory',
        () => open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), closeFile, 36);
      const opened = await handle.stat({ bigint: true });
      if (opened.dev !== identity.dev || opened.ino !== identity.ino) throw storageFailure();
    }
    await syncDirectory(parent);
    check();
  }
  return { path, check, handle };
}

// A successful hard link creates a second name. Neither name is transferred
// until its own release or the end of the publication protocol.
export async function exportFile(owner: StorageOwner, root: string, runId: string, id: string, format: string) {
  const scope = owner.resources;
  const directory = await exportDirectory(owner, root, runId);
  const temporary = join(directory.path, id + '.tmp'), target = join(directory.path, id + '.' + format);
  directory.check();
  const { file, close } = await acquireHandle(owner, 'export-handle', () => open(temporary, 'wx+', 0o600));
  let identity: BigIntStats | undefined;
  const check = async (path: string, written?: BigIntStats, links?: bigint) => {
    const actual = await lstat(path, { bigint: true });
    if (!identity || !sameFile(identity, actual)) throw storageFailure();
    if (written && (actual.nlink !== links || actual.size !== written.size || actual.mtimeNs !== written.mtimeNs ||
        actual.mode !== identity.mode || actual.uid !== identity.uid || actual.gid !== identity.gid))
      throw storageFailure();
    return actual;
  };
  // A rollback may remove one or both names, even after a failed directory
  // sync. Flush successful removals together before releasing the writer.
  let removed = false;
  scope.defer('export-rollback-sync', async () => {
    if (removed && directory.handle) {
      try { await directory.handle.sync(); } catch { throw storageFailure(); }
    }
  }, 32);
  const remove = async (path: string, expected?: BigIntStats) => {
    try {
      directory.check();
      // The other name may already have been rolled back. Verify the link
      // count just observed for this pinned inode before removing this name.
      const current = await check(path);
      if (expected && (current.nlink !== 1n || !unchanged(expected, current))) throw storageFailure();
      directory.check();
      assertFileRevision(path, current, current.nlink);
      await unlink(path);
      removed = true;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw storageFailure();
      directory.check();
    }
  };
  // An inode number can be reused as soon as the last handle closes. Keep
  // the original file alive through both rollback actions (phases 20 and 30)
  // even though publication must observe the writer and reader close results.
  try {
    identity = await file.stat({ bigint: true });
    directory.check();
    const pin = await scope.acquire('export-identity', () => open(temporary, readFlags), closeFile, 35);
    if (identity.size !== 0n || identity.nlink !== 1n || !unchanged(identity, await pin.stat({ bigint: true }))) throw storageFailure();
    directory.check();
  } catch (error) {
    // Until the second handle is verified, only the writer pins the inode.
    scope.defer('export-temporary', async () => {
      if (!identity) {
        // A failed first stat cannot authorize publication. Retry once on
        // the open writer solely to identify our untouched temporary file.
        try { identity = await file.stat({ bigint: true }); } catch { throw storageFailure(); }
      }
      if (identity.size !== 0n) throw storageFailure();
      await remove(temporary, identity);
    }, 0);
    throw error;
  }
  const writer = new CheckedWriter(file);
  // Before the whole stream has synced, a pinned inode alone cannot tell
  // whether the bytes left behind belong to our interrupted write. Check
  // them before close (10), then require the same revision after close.
  let synced = false, partial: BigIntStats | undefined;
  scope.defer('export-prefix', async () => {
    if (synced) return;
    try { partial = await writer.rollbackState(); }
    catch { throw storageFailure(); }
  }, 0);
  const temp = scope.defer('export-temporary', () => {
    if (synced || partial) return remove(temporary, partial);
  }, 30);
  return {
    writer,
    async publish(signal: AbortSignal, bytes: number, sha256: string, checkWriter: () => void) {
      checkAbort(signal);
      await file.sync();
      checkAbort(signal);
      synced = true;
      const written = await file.stat({ bigint: true });
      if (written.size !== BigInt(bytes) || written.nlink !== 1n) throw storageFailure();
      await verifyDigest(file, bytes, sha256, signal);
      await close();
      if ((await check(temporary, written, 1n)).ctimeNs !== written.ctimeNs) throw storageFailure();
      checkWriter();
      checkAbort(signal);
      directory.check();
      assertFileRevision(temporary, written);
      await link(temporary, target);
      const rollback = scope.defer('export-rollback', () => remove(target), 20);
      await syncDirectory(directory.path);
      const linked = await check(temporary, written, 2n);
      directory.check();
      assertFileRevision(temporary, linked, 2n);
      await unlink(temporary);
      temp.disown();
      await syncDirectory(directory.path);
      // Link and unlink both change ctime. An intervening rewrite may have
      // preserved size and mtime, so verify the final bytes before transfer.
      // After link, complete publication or rollback even if cancelled.
      const published = await check(target, written, 1n);
      directory.check();
      const reader = await acquireHandle(owner, 'export-reader', () => open(target, readFlags));
      if (!unchanged(published, await reader.file.stat({ bigint: true }))) throw storageFailure();
      await verifyDigest(reader.file, bytes, sha256);
      await reader.close();
      if (!unchanged(published, await check(target, written, 1n))) throw storageFailure();
      const checkPublished = () => {
        directory.check();
        assertFileRevision(target, published);
      };
      return () => {
        checkPublished();
        // Closing the identity and directory handles can yield. Check the
        // writer once more before releasing the store (phase 40).
        scope.defer('export-writer-check', checkWriter, 37);
        rollback.disown();
        return checkPublished;
      };
    },
  };
}
