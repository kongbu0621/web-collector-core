import { DatabaseSync } from 'node:sqlite';
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { ResourceScope, type CleanupReport } from '../core/resource-scope.js';
import { OperationGroup, onceAsync } from '../core/lifecycle.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { CollectorError } from '../contracts/errors.js';
import { closeFile, sameFile, unchanged } from './file-resources.js';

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
  private nestedCleanupFailed = false;
  private finished = false;
  get closed(): boolean { return this.finished; }
  assertAccepting(): void {
    if (this.stopping) throw storageFailure();
  }
  run<T>(action: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(storageFailure());
    return this.operations.run(async () => {
      this.assertAccepting();
      try { return await action(); }
      catch (error) {
        // decideCleanup attaches a classified aggregate when a shorter
        // lifetime (e.g. exclusive creation) failed to release a resource.
        // Record it before a concurrent close finishes draining this work.
        if (error instanceof CollectorError && error.cause instanceof AggregateError)
          this.nestedCleanupFailed = true;
        throw error;
      }
    }).then(value => {
      this.assertAccepting();
      return value;
    });
  }
  private readonly report = onceAsync(async (): Promise<CleanupReport> => {
    this.stopping = true;
    // Do not introduce an unconditional await here: R18 requires sync release.
    if (this.operations.size) await this.operations.drain();
    const failures = await this.resources.close();
    // Failed native release cannot authorize reuse of the same owner.
    this.finished = !this.nestedCleanupFailed && failures.length === 0;
    return failures;
  });
  readonly close = onceAsync(async (): Promise<void> => {
    const error = decideCleanup(undefined, await this.report());
    if (error) throw error;
  });
  async fail(primary: unknown): Promise<never> {
    const error = classifyStorage(primary);
    // Export closes its handle before publication. The owner then joins the
    // same close promise, so its rejection may already be the primary error.
    let failures = (await this.report()).filter(failure => failure.error !== error);
    if (error.cause instanceof AggregateError && failures.length) {
      // A child that failed to open already reported its own cleanup.
      // Its shared close() can replay those very same errors to the parent.
      // Compare identities, so independent failures with equal codes survive.
      const recorded = new Set(error.cause.errors);
      failures = failures.filter(({ error: release }) =>
        !(release instanceof CollectorError && release.cause instanceof AggregateError &&
          release.cause.errors.length && release.cause.errors.every(item => recorded.has(item))));
    }
    throw decideCleanup(error, failures)!;
  }
}

export function assertDirectory(path: string, expected: BigIntStats): BigIntStats {
  const current = lstatSync(path, { bigint: true });
  if (!current.isDirectory() || expected.dev !== current.dev || expected.ino !== current.ino) throw storageFailure();
  return current;
}

// Open before the first removal. Even on partial failure or a concurrent
// rename, flush that same directory before closing it and checking the result.
export async function holdDirectoryForSync(owner: StorageOwner, path: string, expected: BigIntStats): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await owner.resources.acquire('removal-directory',
    () => open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), closeFile, 10);
  const opened = await handle.stat({ bigint: true });
  if (opened.dev !== expected.dev || opened.ino !== expected.ino) throw storageFailure();
  owner.resources.defer('removal-sync', async () => {
    try { await handle.sync(); } catch { throw storageFailure(); }
  });
}

// SQLite opens by name, not through the file handle used for exclusive
// creation. Never let that second open silently recreate a missing file.
export function openDatabase(path: string, expected: BigIntStats, mode: 'new' | 'existing' | 'read'): DatabaseSync {
  checkDatabaseFile(path, expected, mode === 'new');
  if (mode === 'read') return new DatabaseSync(path, { readOnly: true });
  return new DatabaseSync(pathToFileURL(path).href + '?mode=rw');
}

// Stay synchronous across SQLite open, inspection and release. In particular,
// a queued writer must not run while we still hold a short read transaction.
export function checkDatabaseFile(path: string, expected: BigIntStats, pristine = false): void {
  let current: BigIntStats;
  try { current = lstatSync(path, { bigint: true }); }
  catch { throw storageFailure(); }
  if (current.nlink !== 1n || !sameFile(expected, current) || (pristine && !unchanged(expected, current)))
    throw storageFailure();
}

/** Remember the file created by this handle. A failure does not authorize
 * unlinking the persistent database or opening a replacement. */
export async function createDatabaseFile(path: string): Promise<BigIntStats> {
  const scope = new ResourceScope();
  let primary: unknown;
  try {
    const file = await scope.acquire('database-file', () => open(path, 'wx', 0o600), closeFile);
    // Only the exclusive open above can signal an existing database.
    let created: BigIntStats;
    try { created = await file.stat({ bigint: true }); }
    catch { throw storageFailure(); }
    if (!created.isFile() || created.nlink !== 1n || created.size !== 0n) throw storageFailure();
    return created;
  } catch (error) { primary = error; throw error; }
  finally {
    const failures = await scope.close();
    if (failures.length) throw decideCleanup(primary === undefined ? undefined : classifyStorage(primary), failures)!;
  }
}
