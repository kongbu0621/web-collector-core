import { hash } from './hash.js';
import type { SourceConfig } from './schemas.js';

export function requestKey(source: SourceConfig, url: string): string {
  const spec = source.http_request;
  return spec?.method === 'POST' ? hash([source.source_id, 'POST', url, hash(spec.json)])
    : hash([source.source_id, spec?.method ?? 'GET', url]);
}
