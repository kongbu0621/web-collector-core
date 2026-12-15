import type { BigIntStats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { CollectorError } from '../contracts/errors.js';
import { singleFileState, unchanged } from './file-resources.js';
import { StorageOwner, checkDatabaseFile, closeDatabase, createDatabaseFile, openDatabase, storageFailure } from './storage-owner.js';

// On POSIX, closing a non-SQLite descriptor for the same inode can drop
// process locks. Keep another local caller out until exclusive creation,
// handle close and SQLite admission have finished, even via a directory alias.
const opening = new Set<string>();
const busy = () => new CollectorError('RESUME_INCOMPATIBLE', 'lock', 'Another writer owns this run or session.');

// The persistent lock database has no state writes. Its memory journal retains
// OS-backed exclusion without transient disk journals changing an inventory.
// A new lifetime is admitted only after the preceding one has fully closed.
export class LocalLock {
  private owner?: StorageOwner;
  private held?: { path: string; identity: BigIntStats };
  assertHeld(): void {
    if (!this.held) throw storageFailure();
    checkDatabaseFile(this.held.path, this.held.identity);
  }
  async acquire(path: string, create = true): Promise<void> {
    if (this.owner && !this.owner.closed) throw storageFailure();
    const owner = this.owner = new StorageOwner();
    let reserved: string | undefined;
    try {
      await owner.run(async () => {
        const parent = await stat(dirname(path), { bigint: true });
        const key = [parent.dev, parent.ino, basename(path)].join(':');
        if (opening.has(key)) throw busy();
        opening.add(key);
        reserved = key;
        let created: BigIntStats | undefined;
        if (create) {
          // Only a failed exclusive open is a collision. A close error cannot
          // be interpreted as EEXIST and silently grant a lock.
          try { created = await createDatabaseFile(path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
        const identity = await singleFileState(path);
        if (!identity || (created && !unchanged(created, identity))) throw storageFailure();
        const db = owner.resources.own('lock-database', openDatabase(path, identity, created ? 'new' : 'existing'),
          value => { this.held = undefined; closeDatabase(value); });
        checkDatabaseFile(path, identity, !!created);
        db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;');
        this.held = { path, identity };
      });
      this.assertHeld();
    } catch (error) {
      const primary = (error as { errcode?: number })?.errcode === 5 || /database is locked/.test(String(error))
        ? busy()
        : error instanceof CollectorError ? error : new CollectorError('STORAGE_ERROR', 'lock', 'Cannot acquire the local writer lock.');
      return owner.fail(primary);
    } finally { if (reserved !== undefined) opening.delete(reserved); }
  }
  close(): Promise<void> { return this.owner?.close() ?? Promise.resolve(); }
}
