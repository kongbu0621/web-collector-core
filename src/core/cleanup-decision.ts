import { CollectorError, safeError } from '../contracts/errors.js';
import type { CleanupReport } from './resource-scope.js';

/** Pure error selection. Storage failure dominates; otherwise preserve the
 * operation error, then the first cleanup failure in stable release order.
 * Raw errors stay in the internal scope report. The non-enumerable cause
 * contains classified errors only; public event data uses the existing schema.
 */
export function decideCleanup(primary: unknown, failures: CleanupReport): CollectorError | undefined {
  const errors = [...(primary === undefined ? [] : [primary]), ...failures.map(failure => failure.error)];
  if (!errors.length) return undefined;
  const classified = errors.map(error => safeError(error));
  const selected = classified.find(error => error.code === 'STORAGE_ERROR') ?? classified[0]!;
  if (!failures.length) return selected;
  const result = new CollectorError(selected.code, selected.stage, selected.message, selected.retryable, selected.retry_after_ms);
  Object.defineProperty(result, 'cause', { value: new AggregateError(classified, 'Operation and resource cleanup failures.') });
  return result;
}
