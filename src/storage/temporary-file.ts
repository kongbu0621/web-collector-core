import { open, lstat, unlink, link } from 'node:fs/promises';
import { dirname } from 'node:path';
import { onceAsync } from '../core/lifecycle.js';
import { closeFile, syncDirectory } from './file-resources.js';
import { StorageOwner, storageFailure } from './storage-owner.js';
import { checkAbort } from '../contracts/errors.js';

// A successful hard link creates a second name. Neither name is transferred
// until its own release or the end of the publication protocol.
export async function exportFile(owner: StorageOwner, temporary: string, target: string) {
  const scope = owner.resources;
  let close!: () => Promise<void>;
  const file = await scope.acquire('export-handle', async () => {
    const handle = await open(temporary, 'wx', 0o600);
    close = onceAsync(() => closeFile(handle));
    return handle;
  }, () => close(), 10);
  let identity: { dev: bigint; ino: bigint } | undefined;
  const check = async (path: string) => {
    const actual = await lstat(path, { bigint: true });
    if (!actual.isFile() || !identity || identity.dev !== actual.dev || identity.ino !== actual.ino) throw storageFailure();
  };
  const remove = async (path: string) => {
    try { await check(path); await unlink(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw storageFailure(); }
  };
  const temp = scope.defer('export-temporary', () => remove(temporary), 30);
  identity = await file.stat({ bigint: true });
  return {
    file,
    async publish(signal: AbortSignal) {
      checkAbort(signal);
      await file.sync();
      await close();
      await check(temporary);
      checkAbort(signal);
      await link(temporary, target);
      const rollback = scope.defer('export-rollback', () => remove(target), 20);
      await syncDirectory(dirname(target));
      await check(temporary);
      await unlink(temporary);
      temp.disown();
      await syncDirectory(dirname(target));
      await check(target);
      return rollback;
    },
  };
}
