import type { DiscoveryBatch } from '../adapters/discover.js';
import { eventSchema, type CollectEvent, type CollectedRecord, type PageResult } from '../contracts/schemas.js';
import { CollectorError, safeError } from '../contracts/errors.js';
import type { RunStore, Job, WriteProgress } from '../storage/run-store.js';
import { storageFailure } from '../storage/storage-owner.js';
import { ConsumerClosed } from './channel.js';

interface EventProgress extends WriteProgress {
  onCommitted?: () => void;
  expectedAttempt?: Job['last_attempt'];
  run_id: string;
  seq: number;
  type: CollectEvent['type'];
  request_id?: string;
  record_key?: string;
  content_hash?: string;
  accepted: boolean;
}

// A journal fault cannot authorize another request, even if the underlying
// operation happens to throw a retryable collector error.
function journalFailure(error: unknown): CollectorError {
  return error instanceof CollectorError && error.code === 'STORAGE_ERROR' ? error : storageFailure();
}

// A single writer holds only the active operation, never a second journal.
// Each call creates a distinct receipt. SQLite remains the recovery authority.
export class ResultCommit {
  currentPage?: WriteProgress & { request_id: string };
  currentEvent?: EventProgress;
  ending?: EventProgress;
  deliveryFailure?: CollectorError;

  constructor(private store: RunStore, private send: (event: CollectEvent, receipt: { accepted: boolean }) => Promise<void>) {}

  private async storage<T>(operation: () => T | Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) { throw journalFailure(error); }
  }

  // Keep synchronous admission checks in the same turn as the transaction.
  deferUntil(until: number): void {
    try { this.store.deferUntil(until); }
    catch (error) { throw journalFailure(error); }
  }

  readonly emit = async (type: CollectEvent['type'], data: unknown, admit?: () => boolean, onCommitted?: () => void,
    expectedAttempt?: Job['last_attempt']) => {
    const run_id = this.store.run_id;
    const seq = await this.storage(() => this.store.seq + 1);
    const event = eventSchema.parse({ schema_version: '4', run_id, seq, timestamp: new Date().toISOString(), type, data });
    const fact: EventProgress = {
      run_id, seq, type, committed: false, derived: 0, accepted: false, onCommitted, expectedAttempt,
      ...('request_id' in event.data ? { request_id: event.data.request_id } : {}),
      ...(event.type === 'record_committed' ? { record_key: event.data.record_key, content_hash: event.data.content_hash } : {}),
    };
    this.currentEvent = fact;
    if (type === 'run_finished' || type === 'run_paused') this.ending = fact;
    // Admission runs inside the writer queue, before the transaction. Keep
    // its stop/budget decision separate from failures of the write itself.
    let denied: { error: unknown } | undefined;
    const check = admit && (() => {
      try { return admit(); }
      catch (error) { denied = { error }; return false; }
    });
    const admitted = await this.storage(() => this.store.appendEvent(event, fact, check));
    if (denied) throw denied.error;
    if (admitted === false) return false;
    // After iterator return there is no reader for subsequent journal
    // entries. The transaction still counts, the delivery receipt stays false.
    if (this.deliveryFailure instanceof ConsumerClosed) return true;
    try { await this.send(event, fact); }
    catch (error) {
      this.deliveryFailure = safeError(error, 'output');
      throw this.deliveryFailure;
    }
    return true;
  };

  async acknowledge(): Promise<void> {
    for (const record of await this.storage(() => this.store.unacknowledgedRecords())) await this.emit('record_committed', record);
    for (const page of await this.storage(() => this.store.unreportedPages())) await this.emit('page_result', page);
  }

  async page(result: PageResult, records: CollectedRecord[], batch: DiscoveryBatch | undefined,
    enqueue: (jobs: Job[]) => Promise<void>, observedStop?: CollectorError) {
    const fact = { request_id: result.request_id, committed: false, derived: 0 };
    this.currentPage = fact;
    const added = await this.storage(() => this.store.commitPage(result, records, batch, fact, observedStop));
    await enqueue(added);
    await this.acknowledge();
    return { fact, added };
  }
}
