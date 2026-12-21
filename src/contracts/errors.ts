import type { ErrorCode, ErrorInfo, BackendName } from './schemas.js';

export function isHttpRedirect(status: number): boolean {
  return [301, 302, 303, 307, 308].includes(status);
}

// The transport and the journal must agree on the status alone. Only the
// transport can also inspect a response body for a challenge.
export function httpRejection(status: number): { code: ErrorCode; message: string; retryable: boolean } | null {
  if (status === 429) return { code: 'RATE_LIMITED', message: 'Source rate limit reached.', retryable: true };
  if (status === 401) return { code: 'AUTH_REQUIRED', message: 'Source requires a valid authenticated session.', retryable: false };
  if (status === 403) return { code: 'POLICY_DENIED', message: 'Source denied access; the reason is not established.', retryable: false };
  if (status < 200 || status >= 300)
    return { code: 'HTTP_ERROR', message: 'Source returned an unsuccessful HTTP status.', retryable: status >= 500 };
  return null;
}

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
