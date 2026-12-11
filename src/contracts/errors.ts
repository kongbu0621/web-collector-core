import type { ErrorCode, ErrorInfo, BackendName } from './schemas.js';

export class CollectorError extends Error {
  constructor(public readonly code: ErrorCode, public readonly stage: string, message: string,
    public readonly retryable = false, public readonly retry_after_ms: number | null = null) { super(message); this.name = 'CollectorError'; }
  toJSON(attempt_count = 0, backend: BackendName | null = null): ErrorInfo {
    return { code: this.code, stage: this.stage, message: this.message, retryable: this.retryable, retry_after_ms: this.retry_after_ms, attempt_count, backend };
  }
}
export function safeError(error: unknown, stage = 'runtime'): CollectorError {
  if (error instanceof CollectorError) return error;
  // Never echo dependency exception messages: they can contain URLs, headers or local paths.
  return new CollectorError('INTERNAL_ERROR', stage, 'Unexpected internal failure; no successful completion was recorded.');
}
export function abortError(signal: AbortSignal): CollectorError {
  return signal.reason instanceof CollectorError ? signal.reason : new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.');
}
export function checkAbort(signal: AbortSignal): void { if (signal.aborted) throw abortError(signal); }
