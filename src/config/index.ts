import { isIP } from 'node:net';
import { load } from 'cheerio';
import { sourceSchema, requestSchema, type SourceConfig, type CollectRequest } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';

export function checkedUrl(input: string, source: SourceConfig): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new CollectorError('POLICY_DENIED', 'scope', 'Invalid target URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !source.allowed_hosts.includes(url.hostname)) {
    throw new CollectorError('POLICY_DENIED', 'scope', 'Target protocol, credentials or host is outside the configured scope.');
  }
  for (const key of url.searchParams.keys()) {
    if (/(token|password|passwd|secret|signature|api[-_]?key|authorization|credential)/i.test(key))
      throw new CollectorError('POLICY_DENIED', 'scope', 'Credential-bearing URLs are not supported in S1.');
  }
  // HTTP cannot resolve SPA hash routes; silently dropping them would merge distinct pages.
  if (url.hash) throw new CollectorError('POLICY_DENIED', 'scope', 'URL fragments require a browser adapter; HTTP S1 does not discard them.');
  return url;
}
export function validateConfig(input: unknown): SourceConfig {
  const parsed = sourceSchema.safeParse(input);
  if (!parsed.success) throw new CollectorError('CONFIG_INVALID', 'config', 'Source configuration does not match the S1 schema.');
  const source = parsed.data;
  for (const host of source.allowed_hosts) {
    try { const u = new URL(`http://${host}`); if (u.hostname !== host || u.host !== host || u.pathname !== '/' || u.username || u.password) throw new Error(); }
    catch { throw new CollectorError('CONFIG_INVALID', 'config', 'allowed_hosts must contain normalized hostnames or bracketed IPv6 addresses without ports.'); }
  }
  if (source.allowed_private_addresses.some(address => !isIP(address)))
    throw new CollectorError('CONFIG_INVALID', 'config', 'Private-network exceptions must be exact IP addresses.');
  const extraction = source.extraction;
  if (Object.keys(extraction.fields).length === 0 || Object.keys(extraction.fields).length > 100 ||
      extraction.required_fields.some(key => !Object.hasOwn(extraction.fields, key)) ||
      (extraction.id_field && !Object.hasOwn(extraction.fields, extraction.id_field)))
    throw new CollectorError('CONFIG_INVALID', 'config', 'Required and identity fields must be defined in the extraction mapping.');
  if (extraction.adapter === 'html') {
    try { const $ = load('<html><body></body></html>');
      for (const selector of [extraction.item_selector, extraction.empty_selector, ...Object.values(extraction.fields).map(f => f.selector)]) if (selector) $(selector);
    } catch { throw new CollectorError('CONFIG_INVALID', 'config', 'An extraction selector is invalid.'); }
  }
  return source;
}
export function validateRequest(input: unknown, source: SourceConfig): CollectRequest {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success || parsed.data.source_id !== source.source_id)
    throw new CollectorError('CONFIG_INVALID', 'config', 'Request must match the S1 schema and source_id.');
  for (const url of parsed.data.seed_urls) checkedUrl(url, source);
  return parsed.data;
}
