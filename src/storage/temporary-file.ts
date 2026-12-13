import { open, lstat, unlink, link } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { onceAsync } from '../core/lifecycle.js';
import { closeFile, sameFile, syncDirectory } from './file-resources.js';
import { StorageOwner, storageFailure } from './storage-owner.js';
import { checkAbort } from '../contracts/errors.js';

// A successful hard link creates a second name. Neither name is transferred
// until its own release or the end of the publication protocol.
export async function exportFile(owner: StorageOwner, temporary: string, target: string) {
  const scope = owner.resources;
  let close!: () => Promise<void>;
  const file = await scope.acquire('export-handle', async () => {
    const handle = await open(temporary, 'wx+', 0o600);
    close = onceAsync(() => closeFile(handle));
    return handle;
  }, () => close(), 10);
  let identity: BigIntStats | undefined;
  const check = async (path: string, written?: BigIntStats, links?: bigint) => {
    const actual = await lstat(path, { bigint: true });
    if (!identity || !sameFile(identity, actual)) throw storageFailure();
    if (written && (actual.nlink !== links || actual.size !== written.size || actual.mtimeNs !== written.mtimeNs))
      throw storageFailure();
    return actual;
  };
  const remove = async (path: string) => {
    try { await check(path); await unlink(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw storageFailure(); }
  };
  const temp = scope.defer('export-temporary', () => remove(temporary), 30);
  identity = await file.stat({ bigint: true });
  return {
    file,
    async publish(signal: AbortSignal, bytes: number, sha256: string) {
      checkAbort(signal);
      await file.sync();
      // Verify the actual output through the still-owned handle. Reading by
      // explicit offset keeps memory bounded and never reopens a replaced path.
      const written = await file.stat({bigint:true});
      if (written.size !== BigInt(bytes) || written.nlink !== 1n) throw storageFailure();
      const digest = createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(bytes, 128 * 1024));
      let offset = 0;
      while (offset < bytes) {
        checkAbort(signal);
        const {bytesRead} = await file.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset);
        if (!bytesRead) throw storageFailure();
        digest.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (digest.digest('hex') !== sha256) throw storageFailure();
      await close();
      if ((await check(temporary, written, 1n)).ctimeNs !== written.ctimeNs) throw storageFailure();
      checkAbort(signal);
      await link(temporary, target);
      const rollback = scope.defer('export-rollback', () => remove(target), 20);
      await syncDirectory(dirname(target));
      await check(temporary, written, 2n);
      await unlink(temporary);
      temp.disown();
      await syncDirectory(dirname(target));
      await check(target, written, 1n);
      return rollback;
    },
  };
}
