import { unlink, type FileHandle } from 'node:fs/promises';
import { CollectorError } from '../contracts/errors.js';

// Ownership starts only after exclusive open succeeds and ends at rename or
// unlink. Never delete a colliding file, and still try unlink if close fails.
export async function discardTemporaryFile(file: FileHandle | undefined, path: string | undefined, owned: boolean): Promise<void> {
  let failed = false;
  try { await file?.close(); } catch { failed = true; }
  if (owned && path) {
    try { await unlink(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed = true; }
  }
  if (failed) throw new CollectorError('STORAGE_ERROR', 'storage', 'Cannot finish local temporary-file cleanup.');
}
