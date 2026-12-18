import type { SourceConfig, CollectedRecord } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { requestKey } from '../contracts/request-key.js';
import { hash } from '../contracts/hash.js';

// Derive the method/body scope once per page, including during journal checks.
export function pageRecordKey(source: SourceConfig, url: string) {
  const scope = source.http_request && source.http_request.method !== 'GET' ? requestKey(source, url) : source.source_id;
  return (id: string | null, index: number) => hash(id === null ? [scope, 'url-position', url, index] : [scope, 'id', id]);
}

export function recordIdentity(source: SourceConfig, payload: CollectedRecord['payload'], identity: unknown, required: boolean): string | null {
  for (const key of source.extraction.required_fields) {
    const value = Object.hasOwn(payload, key) ? payload[key] : undefined;
    if (value === null || value === undefined || typeof value === 'string' && !value.trim())
      throw new CollectorError('CONTENT_INVALID', 'validation', 'A required extracted field is missing or blank.');
  }
  if (!required && (identity === undefined || identity === null)) return null;
  if (typeof identity === 'number' && Number.isInteger(identity) && !Number.isSafeInteger(identity))
    throw new CollectorError('CONTENT_INVALID', 'validation', 'Supply integer identities outside the safe range as strings.');
  if (!(typeof identity === 'string' && identity.trim() || typeof identity === 'number' && Number.isFinite(identity)))
    throw new CollectorError('CONTENT_INVALID', 'validation', 'The configured identity field must be a nonempty string or finite number.');
  return String(identity);
}

export function makeRecords(url: string, source: SourceConfig, run_id: string, payloads: CollectedRecord['payload'][],
  identities: unknown[] = [], requireIdentity = false): CollectedRecord[] {
  const ids = new Set<string>();
  if (payloads.length > source.limits.max_records_per_page)
    throw new CollectorError('BUDGET_EXCEEDED', 'validation', 'Page exceeds the record limit.');
  const key = pageRecordKey(source, url);
  return payloads.map((payload, index) => {
    const source_record_id = recordIdentity(source, payload, identities[index], requireIdentity);
    if (source_record_id !== null) {
      if (ids.has(source_record_id)) throw new CollectorError('CONTENT_INVALID', 'validation', 'A page contains duplicate source record IDs.');
      ids.add(source_record_id);
    }
    return { schema_version: '4', run_id, source_id: source.source_id, source_record_id,
      record_key: key(source_record_id, index), url, collected_at: new Date().toISOString(),
      published_at: null, content_hash: hash(payload), payload };
  });
}
