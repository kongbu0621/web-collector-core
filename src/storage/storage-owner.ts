import { DatabaseSync } from 'node:sqlite';
import { open } from 'node:fs/promises';
import { ResourceScope, type CleanupReport } from '../core/resource-scope.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { CollectorError } from '../contracts/errors.js';
import { closeFile } from './file-resources.js';

export function storageFailure(): CollectorError {
  return new CollectorError('STORAGE_ERROR', 'storage', 'Local storage operation failed; no successful completion may be assumed.');
}
export function classifyStorage(error: unknown): CollectorError {
  return error instanceof CollectorError ? error : storageFailure();
}
export function closeDatabase(db: DatabaseSync): void {
  try { db.close(); } catch { throw storageFailure(); }
}

/** A storage lifetime joins admitted asynchronous acquisition before releasing
 * its resources. An idle owner starts synchronous releases before yielding, so
 * a SQLite read snapshot cannot block a queued writer on the same thread.
 * Operation failures belong to callers; cleanup facts belong to this owner.
 */
export class StorageOwner {
  readonly resources = new ResourceScope();
  private readonly operations = new OperationGroup();
  private stopping = false;
  private finished = false;
  get closed(): boolean { return this.finished; }
  run<T>(action: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(storageFailure());
    return this.operations.run(async () => {
      if (this.stopping) throw storageFailure();
      return action();
    }).then(value => {
      if (this.stopping) throw storageFailure();
      return value;
    });
  }
  private readonly report = onceAsync(async (): Promise<CleanupReport> => {
    this.stopping = true;
    // Do not introduce an unconditional await here: R18 requires sync release.
    if (this.operations.size) await this.operations.drain();
    const failures = await this.resources.close();
    // Failed native release cannot authorize reuse of the same owner.
    this.finished = failures.length === 0;
    return failures;
  });
  readonly close = onceAsync(async (): Promise<void> => {
    const error = decideCleanup(undefined, await this.report());
    if (error) throw error;
  });
  async fail(primary: unknown): Promise<never> {
    throw decideCleanup(classifyStorage(primary), await this.report())!;
  }
}

/** Creating a persistent SQLite path does not transfer ownership of its handle,
 * nor does a close failure authorize unlinking the persistent database file. */
export async function createDatabaseFile(path: string): Promise<void> {
  const scope = new ResourceScope();
  let primary: unknown;
  try { await scope.acquire('database-file', () => open(path, 'wx', 0o600), closeFile); }
  catch (error) { primary = error; }
  const failures = await scope.close();
  if (failures.length) throw decideCleanup(primary === undefined ? undefined : classifyStorage(primary), failures)!;
  if (primary !== undefined) throw primary;
}
