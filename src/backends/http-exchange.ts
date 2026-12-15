import type { ImpitResponse } from 'impit';
import { CollectorError, checkAbort } from '../contracts/errors.js';
import { ResourceScope, type CleanupReport } from '../core/resource-scope.js';
import { OperationGroup } from '../core/lifecycle.js';

/** One redirect hop. The response is owned before headers/cookies/journal work.
 * Cancel the stream and abort native work before joining pending reads; release
 * its lock afterwards, even when cancellation fails. No private Impit API. */
export class HttpExchange {
  private readonly owner = new ResourceScope();
  private readonly reads = new OperationGroup();
  private readonly stop = new AbortController();
  readonly signal: AbortSignal;
  private received = false;
  private body?: ReadableStream<Uint8Array>;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private complete = false;
  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.stop.signal]);
    this.owner.defer('stop-admission', () => {
      this.reads.stop();
      // A pending native acquisition must be interrupted before it can be joined.
      if (!this.received) this.interrupt();
    }, 0);
    this.owner.defer('reads', () => this.reads.drain(), 20);
    const aborted = () => { void this.close(); };
    signal.addEventListener('abort', aborted, { once: true });
    this.owner.defer('abort-listener', () => signal.removeEventListener('abort', aborted), 0);
    // receive() checks a pre-aborted signal before starting a native operation.
  }
  private interrupt(): void { this.stop.abort(new CollectorError('CANCELLED', 'http', 'The HTTP exchange is closing.')); }
  async receive(factory: (signal: AbortSignal) => Promise<ImpitResponse>): Promise<ImpitResponse> {
    checkAbort(this.signal);
    return this.owner.acquire('response', async () => {
      const response = await factory(this.signal); this.received = true; return response;
    }, async response => {
      let pending: Promise<void> | undefined;
      try {
        if (!this.complete) pending = this.reader ? this.reader.cancel() : (this.body ??= response.body).cancel();
      } finally { this.interrupt(); }
      await pending;
    }, 10);
  }
  async read(response: ImpitResponse, byteLimit: number, checkElapsed?: () => void): Promise<Uint8Array[]> {
    checkAbort(this.signal);
    this.body ??= response.body;
    const reader = await this.owner.acquire('reader', async () => {
      this.reader = this.body!.getReader(); return this.reader;
    }, reader => reader.releaseLock(), 30);
    const chunks: Uint8Array[] = []; let size = 0;
    checkElapsed?.();
    while (true) {
      checkAbort(this.signal);
      const chunk = await this.reads.run(() => reader.read());
      // A late EOF still consumes the stream. Release its lock without
      // cancelling it again, even if the elapsed check rejects the result.
      if (chunk.done) this.complete = true;
      checkElapsed?.();
      checkAbort(this.signal);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > byteLimit) throw new CollectorError('CONTENT_TOO_LARGE', 'http', 'Decoded response exceeds the configured byte limit.');
      chunks.push(chunk.value);
    }
    return chunks;
  }
  close(): Promise<CleanupReport> { return this.owner.close(); }
}
