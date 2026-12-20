import { open, lstat, unlink, link, type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { onceAsync } from '../core/lifecycle.js';
import { assertFileRevision, closeFile, sameFile, syncDirectory, unchanged } from './file-resources.js';
import { StorageOwner, storageFailure } from './storage-owner.js';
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
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset);
    if (!bytesRead) throw storageFailure();
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (digest.digest('hex') !== sha256) throw storageFailure();
}

// A rename can change ctime. The first stat under the new name cannot tell
// whether the bytes changed between the rename and that stat.
export async function verifyPublishedFile(path: string, published: BigIntStats, bytes: number, sha256: string): Promise<void> {
  const owner = new StorageOwner();
  try {
    const reader = await owner.resources.acquire('published-reader', () => open(path, readFlags), closeFile);
    const current = await reader.stat({ bigint: true });
    if (current.nlink !== 1n || current.size !== BigInt(bytes) || !unchanged(published, current)) throw storageFailure();
    await verifyDigest(reader, bytes, sha256);
  } catch (error) { return owner.fail(error); }
  await owner.close();
  assertFileRevision(path, published);
}

// A successful hard link creates a second name. Neither name is transferred
// until its own release or the end of the publication protocol.
export async function exportFile(owner: StorageOwner, temporary: string, target: string) {
  const scope = owner.resources;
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
  const remove = async (path: string) => {
    try {
      // The other name may already have been rolled back. Verify the link
      // count just observed for this pinned inode before removing this name.
      const current = await check(path);
      assertFileRevision(path, current, current.nlink);
      await unlink(path);
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw storageFailure(); }
  };
  // An inode number can be reused as soon as the last handle closes. Keep
  // the original file alive through both rollback actions (phases 20 and 30)
  // even though publication must observe the writer and reader close results.
  try {
    identity = await file.stat({ bigint: true });
    const pin = await scope.acquire('export-identity', () => open(temporary, readFlags), closeFile, 35);
    if (identity.nlink !== 1n || !unchanged(identity, await pin.stat({ bigint: true }))) throw storageFailure();
  } catch (error) {
    // Until the second handle is verified, only the writer pins the inode.
    scope.defer('export-temporary', () => remove(temporary), 0);
    throw error;
  }
  const temp = scope.defer('export-temporary', () => remove(temporary), 30);
  return {
    file,
    async publish(signal: AbortSignal, bytes: number, sha256: string, checkWriter: () => void) {
      checkAbort(signal);
      await file.sync();
      const written = await file.stat({ bigint: true });
      if (written.size !== BigInt(bytes) || written.nlink !== 1n) throw storageFailure();
      await verifyDigest(file, bytes, sha256, signal);
      await close();
      if ((await check(temporary, written, 1n)).ctimeNs !== written.ctimeNs) throw storageFailure();
      checkWriter();
      checkAbort(signal);
      assertFileRevision(temporary, written);
      await link(temporary, target);
      const rollback = scope.defer('export-rollback', () => remove(target), 20);
      await syncDirectory(dirname(target));
      const linked = await check(temporary, written, 2n);
      assertFileRevision(temporary, linked, 2n);
      await unlink(temporary);
      temp.disown();
      await syncDirectory(dirname(target));
      // Link and unlink both change ctime. An intervening rewrite may have
      // preserved size and mtime, so verify the final bytes before transfer.
      // After link, complete publication or rollback even if cancelled.
      const published = await check(target, written, 1n);
      const reader = await acquireHandle(owner, 'export-reader', () => open(target, readFlags));
      if (!unchanged(published, await reader.file.stat({ bigint: true }))) throw storageFailure();
      await verifyDigest(reader.file, bytes, sha256);
      await reader.close();
      if (!unchanged(published, await check(target, written, 1n))) throw storageFailure();
      // The caller still checks the writer and builds the report. Keep
      // rollback armed until that work and the final path check succeed.
      return () => {
        assertFileRevision(target, published);
        rollback.disown();
      };
    },
  };
}
