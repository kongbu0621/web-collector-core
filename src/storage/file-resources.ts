import { open, rename, unlink, type FileHandle } from 'node:fs/promises';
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
    const dir = await owner.acquire('directory', () => open(path, 'r'), closeFile);
    await dir.sync();
  } catch (error) { primary = error; throw error; }
  finally {
    const failures = await owner.close();
    // Preserve ordinary filesystem errors (including ENOENT) unless cleanup
    // itself fails. Callers use those codes to distinguish absent state.
    if (failures.length) throw decideCleanup(primary, failures)!;
  }
}

/** One exclusive temporary path. Rename transfers its ownership only after
 * success; a failed close still reaches unlink. No persistent target rollback.
 * Hard-link exports have a different publication contract and do not use this. */
async function writeOwnedFile(path: string, destination: string | undefined, write: (file: FileHandle) => Promise<void>): Promise<void> {
  const owner = new ResourceScope(); let file: FileHandle | undefined, owned = false, primary: unknown;
  const close = onceAsync(async () => { if (file) await closeFile(file); });
  owner.defer('temporary-path', async () => {
    if (!owned) return;
    try { await unlink(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new CollectorError('STORAGE_ERROR', 'storage', 'Cannot remove an owned temporary file.'); }
  }, 20);
  try {
    file = await owner.acquire('temporary-handle', async () => {
      const acquired = await open(path, 'wx', 0o600); owned = true; file = acquired; return acquired;
    }, () => close(), 10);
    await write(file); await file.sync(); await close();
    if (destination !== undefined) {
      await rename(path, destination); owned = false;
      await syncDirectory(dirname(destination));
    }
  } catch (error) { primary = error; throw error; }
  finally { const failures = await owner.close(); if (failures.length) throw decideCleanup(primary, failures)!; }
}
export function writeAtomicFile(temporary: string, destination: string, write: (file: FileHandle) => Promise<void>): Promise<void> {
  return writeOwnedFile(temporary, destination, write);
}
export function probeWritableFile(path: string): Promise<void> {
  return writeOwnedFile(path, undefined, file => file.writeFile('probe'));
}
