import { CollectorError } from '../contracts/errors.js';

/** Capture connection state before teardown changes it. */
export function browserError(error: unknown, connected: boolean): CollectorError {
  return error instanceof CollectorError ? error
    : /certificate|ssl|cert_/i.test(String(error)) ? new CollectorError('TLS_ERROR', 'browser', 'Browser TLS validation failed.')
    : /timeout/i.test(String(error)) ? new CollectorError('TIMEOUT', 'browser', 'Browser operation exceeded its deadline.')
    : new CollectorError(connected ? 'NETWORK_ERROR' : 'BROWSER_CRASH', 'browser', 'Browser page could not complete.');
}
