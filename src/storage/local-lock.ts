import { DatabaseSync } from 'node:sqlite';
import { open, lstat } from 'node:fs/promises';
import { CollectorError } from '../contracts/errors.js';

// A separate SQLite database holds only the OS-backed writer lock. The state
// database can commit while this transaction remains exclusive. Process death
// releases the lock: no PID guessing or stale-file unlink race is involved.
export class LocalLock {
  private db?: DatabaseSync;
  async acquire(path: string, create = true): Promise<void> {
    try {
      try { if(create){const file = await open(path, 'wx', 0o600); await file.close();} }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error();
      this.db = new DatabaseSync(path);
      // No state is ever written here. A memory journal avoids transient disk
      // journals changing a cleanup inventory while retaining SQLite OS locks.
      this.db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;');
    } catch (error) {
      this.close();
      if ((error as { errcode?: number }).errcode === 5 || /database is locked/.test(String(error)))
        throw new CollectorError('RESUME_INCOMPATIBLE', 'lock', 'Another process owns this run or session.');
      throw new CollectorError('STORAGE_ERROR', 'lock', 'Cannot acquire the local writer lock.');
    }
  }
  close(): void { const db = this.db; this.db = undefined; db?.close(); }
}
