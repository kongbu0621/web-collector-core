import type { BigIntStats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CollectorError } from '../contracts/errors.js';
import { singleFileState, unchanged } from './file-resources.js';
import { StorageOwner, checkDatabaseFile, closeDatabase, createDatabaseFile, openDatabase, storageFailure } from './storage-owner.js';

const busy = () => new CollectorError('RESUME_INCOMPATIBLE', 'lock', 'Another writer owns this run or session.');
function lockFailure(error: unknown): CollectorError {
  return error instanceof CollectorError ? error : new CollectorError('STORAGE_ERROR', 'lock', 'Cannot acquire the local writer lock.');
}

// A plain descriptor closed by any thread can drop the process's POSIX
// locks. Reserve the name until that descriptor is closed and SQLite has
// taken over. A named in-memory database shares one writer across Workers
// and module copies, without adding a file to the data directory.
async function whileOpening(path: string, enter: () => Promise<void>): Promise<void> {
  const parent = await stat(dirname(path), { bigint: true });
  const key = [parent.dev, parent.ino, encodeURIComponent(basename(path))].join('-');
  // Dispose before handing back the disk lock. A failed dispose is a
  // separate cleanup failure even when admission has already failed.
  const reservation = new StorageOwner();
  try {
    const gate = reservation.resources.own('opening-database',
      new DatabaseSync(`file:web-collector-core-${key}?mode=memory&cache=shared`),
      db => { try { db[Symbol.dispose](); } catch { throw storageFailure(); } });
    // A build without shared cache would silently give each caller a private
    // database, eliminating exclusion. Fail before touching the lock file.
    if (gate.prepare("SELECT sqlite_compileoption_used('OMIT_SHARED_CACHE') AS omitted").get()?.omitted !== 0)
      throw storageFailure();
    try { gate.prepare('BEGIN IMMEDIATE').run(); }
    catch (error) {
      // SQLITE_LOCKED_SHAREDCACHE is specific to this reservation.
      if ((error as { errcode?: number })?.errcode === 262) throw busy();
      throw error;
    }
    await enter();
  } catch (error) { return reservation.fail(lockFailure(error)); }
  await reservation.close();
}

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
  // Cleanup renames the containing directory while retaining this SQLite
  // connection. The lock file itself must still be the unchanged original.
  assertUnchangedAt(path: string): void {
    if (!this.held) throw storageFailure();
    checkDatabaseFile(path, this.held.identity, true);
  }
  async acquire(path: string, create = true): Promise<void> {
    if (this.owner && !this.owner.closed) throw storageFailure();
    const owner = this.owner = new StorageOwner();
    try {
      await owner.run(() => whileOpening(path, async () => {
        let created: BigIntStats | undefined;
        if (create) {
          // Only a failed exclusive open is a collision. A close error cannot
          // be interpreted as EEXIST and silently grant a lock.
          try { created = await createDatabaseFile(path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
        const identity = await singleFileState(path);
        if (!identity || (created && !unchanged(created, identity))) throw storageFailure();
        try {
          const db = owner.resources.own('lock-database', openDatabase(path, identity, created ? 'new' : 'existing'),
            value => { this.held = undefined; closeDatabase(value); });
          checkDatabaseFile(path, identity, !!created);
          db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;');
        } catch (error) {
          // Interpret SQLITE_BUSY only during SQLite admission. A cleanup
          // error with the same numeric code must never authorize a retry.
          const code = (error as { errcode?: number })?.errcode;
          if (typeof code === 'number' && Number.isInteger(code) && (code & 0xff) === 5) throw busy();
          throw error;
        }
        this.held = { path, identity };
      }));
      this.assertHeld();
    } catch (error) { return owner.fail(lockFailure(error)); }
  }
  close(): Promise<void> { return this.owner?.close() ?? Promise.resolve(); }
}
