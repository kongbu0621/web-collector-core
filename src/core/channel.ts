import { CollectorError } from '../contracts/errors.js';

// Distinguish iterator return from a failed delivery to a live reader.
export class ConsumerClosed extends CollectorError {
  constructor() { super('INTERNAL_ERROR', 'output', 'Event consumer closed.'); }
}

// Rendezvous channel: the producer cannot outrun the event consumer.
export class Channel<T> {
  private pending?: { value: T; receipt?: { accepted: boolean }; resolve: () => void; reject: (error: Error) => void };
  private reader?: () => void;
  private ended = false;
  private error?: unknown;
  async put(value: T, receipt?: { accepted: boolean }): Promise<void> {
    if (this.ended) throw new ConsumerClosed();
    // Never replace an unread event and strand the promise of its writer.
    if (this.pending) throw new CollectorError('INTERNAL_ERROR', 'output', 'Another event is awaiting delivery.');
    await new Promise<void>((resolve, reject) => { this.pending = { value, receipt, resolve, reject }; this.reader?.(); });
  }
  finish(error?: unknown): void { this.error = error; this.ended = true; this.reader?.(); }
  close(): void { this.ended = true; this.pending?.reject(new ConsumerClosed()); this.pending = undefined; this.reader?.(); }
  async next(): Promise<IteratorResult<T>> {
    while (!this.pending && !this.ended) await new Promise<void>(resolve => { this.reader = resolve; });
    this.reader = undefined;
    if (this.pending) { const item = this.pending; this.pending = undefined; if (item.receipt) item.receipt.accepted = true; item.resolve(); return { done: false, value: item.value }; }
    if (this.error) throw this.error;
    return { done: true, value: undefined };
  }
}
