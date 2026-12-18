import { CollectorError } from '../contracts/errors.js';

/** Capture connection state before teardown changes it. */
export function browserError(error: unknown, connected: boolean): CollectorError {
  // A rejection need not be an Error. Diagnostic coercion must never throw
  // past startup rollback or replace the operation's classified failure.
  let message = '';
  try {
    if (error instanceof CollectorError) return error;
    message = String(error);
  } catch { /* No usable diagnostic, fall back to connection state. */ }
  return /certificate|ssl|cert_/i.test(message) ? new CollectorError('TLS_ERROR', 'browser', 'Browser TLS validation failed.')
    : /timeout/i.test(message) ? new CollectorError('TIMEOUT', 'browser', 'Browser operation exceeded its deadline.')
    : new CollectorError(connected ? 'NETWORK_ERROR' : 'BROWSER_CRASH', 'browser', 'Browser page could not complete.');
}
