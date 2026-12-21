import { CollectorError } from '../contracts/errors.js';

// Playwright can append both "at <url>" and a multiline call log. Neither
// the URL nor the operations listed there identify the cause of the failure.
export function browserDiagnostic(message: string): 'TLS_ERROR' | 'TIMEOUT' | undefined {
  const reason = message.split(/\r?\nCall log:/, 1)[0]!.replace(/https?:\/\/\S+/gi, '');
  if (/^TimeoutError:/i.test(reason)) return 'TIMEOUT';
  if (/\b(?:SEC_ERROR_|MOZILLA_PKIX_ERROR_)|(?:^|[^a-z0-9])(?:cert_|(?:ssl|tls|certificate)(?:\b|_))/i.test(reason))
    return 'TLS_ERROR';
  if (/timeout|timed[ _]out/i.test(reason)) return 'TIMEOUT';
}

/** Capture connection state before teardown changes it. */
export function browserError(error: unknown, connected: boolean): CollectorError {
  // A rejection need not be an Error. Diagnostic coercion must never throw
  // past startup rollback or replace the operation's classified failure.
  let message = '';
  try {
    if (error instanceof CollectorError) return error;
    message = String(error);
  } catch { /* No usable diagnostic, fall back to connection state. */ }
  const code = browserDiagnostic(message);
  return code === 'TLS_ERROR' ? new CollectorError('TLS_ERROR', 'browser', 'Browser TLS validation failed.')
    : code === 'TIMEOUT' ? new CollectorError('TIMEOUT', 'browser', 'Browser operation exceeded its deadline.')
    : new CollectorError(connected ? 'NETWORK_ERROR' : 'BROWSER_CRASH', 'browser', 'Browser page could not complete.');
}
