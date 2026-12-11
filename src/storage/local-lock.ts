import { DatabaseSync } from 'node:sqlite';
import { lstat } from 'node:fs/promises';
import { CollectorError } from '../contracts/errors.js';
import { StorageOwner, closeDatabase, createDatabaseFile, storageFailure } from './storage-owner.js';

// The persistent lock database has no state writes. Its memory journal retains
// OS-backed exclusion without transient disk journals changing an inventory.
// A new lifetime is admitted only after the preceding one has fully closed.
export class LocalLock {
  private owner?: StorageOwner;
  async acquire(path: string, create = true): Promise<void> {
    if (this.owner && !this.owner.closed) throw storageFailure();
    const owner = this.owner = new StorageOwner();
    try {
      await owner.run(async () => {
        if (create) {
          // Only a failed exclusive open is a collision. A close error cannot
          // be interpreted as EEXIST and silently grant a lock.
          try { await createDatabaseFile(path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw storageFailure();
        const db = owner.resources.own('lock-database', new DatabaseSync(path), closeDatabase);
        db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;');
      });
    } catch (error) {
      const primary = (error as { errcode?: number }).errcode === 5 || /database is locked/.test(String(error))
        ? new CollectorError('RESUME_INCOMPATIBLE', 'lock', 'Another process owns this run or session.')
        : error instanceof CollectorError ? error : new CollectorError('STORAGE_ERROR', 'lock', 'Cannot acquire the local writer lock.');
      return owner.fail(primary);
    }
  }
  close(): Promise<void> { return this.owner?.close() ?? Promise.resolve(); }
}
