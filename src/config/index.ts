import { checkPlainJson } from '../adapters/plain-json.js';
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
      throw new CollectorError('POLICY_DENIED', 'scope', 'Credential-bearing URLs are not supported in this schema.');
  }
  // HTTP cannot resolve SPA hash routes; silently dropping them would merge distinct pages.
  if (url.hash) throw new CollectorError('POLICY_DENIED', 'scope', 'This version does not support URL fragment routes; they are not silently discarded.');
  return url;
}
export function validateConfig(input: unknown): SourceConfig {
  if (input && typeof input === 'object' && 'extraction' in input && input.extraction && typeof input.extraction === 'object' && 'adapter' in input.extraction && input.extraction.adapter === 'plugin' && 'options' in input.extraction && input.extraction.options !== undefined) {
    try { checkPlainJson(input.extraction.options, 1048576); } catch { throw new CollectorError('CONFIG_INVALID','config','Plugin options must be bounded plain JSON.'); }
  }
  const parsed = sourceSchema.safeParse(input);
  if (!parsed.success) throw new CollectorError('CONFIG_INVALID', 'config', 'Source configuration does not match the source schema.');
  const source = parsed.data;
  for (const host of [...source.allowed_hosts, ...source.resource_hosts]) {
    try { const u = new URL(`http://${host}`); if (u.hostname !== host || u.host !== host || u.pathname !== '/' || u.username || u.password) throw new Error(); }
    catch { throw new CollectorError('CONFIG_INVALID', 'config', 'allowed_hosts must contain normalized hostnames or bracketed IPv6 addresses without ports.'); }
  }
  if (source.allowed_private_addresses.some(address => !isIP(address)))
    throw new CollectorError('CONFIG_INVALID', 'config', 'Private-network exceptions must be exact IP addresses.');
  const extraction = source.extraction;
  const spec = source.http_request;
  if ((source.session_idle_seconds || source.session_clear_on_auth_failure) && !source.session_ref)
    throw new CollectorError('CONFIG_INVALID', 'config', 'Session expiry requires a session reference.');
  const evidence = source.evidence;
  if (evidence && (!(evidence.raw || evidence.screenshot) || source.credential_ref || source.session_ref ||
      spec?.method === 'HEAD' || (source.mode === 'http' && evidence.screenshot) ||
      source.retention?.source_max_days === 0 || source.retention?.retain_days === 0))
    throw new CollectorError('CONFIG_INVALID', 'config', 'Evidence requires a permitted, non-session source and applicable capture type.');
  if ((spec || source.credential_ref) && source.mode !== 'http')
    throw new CollectorError('CONFIG_INVALID', 'config', 'Explicit HTTP requests require HTTP mode.');
  if (spec?.method === 'HEAD' && (extraction.adapter !== 'json' || source.discovery))
    throw new CollectorError('CONFIG_INVALID', 'config', 'HEAD requires JSON metadata extraction without discovery.');
  if (spec?.method === 'POST') {
    const endpoint = checkedUrl(spec.endpoint, source);
    if (endpoint.href !== spec.endpoint || source.discovery || extraction.adapter === 'plugin' ||
        Object.keys(spec.json).some(k => /token|password|passwd|secret|signature|api_?key|authorization|credential|cookie/i.test(k)) ||
        Buffer.byteLength(JSON.stringify(spec.json)) > 65536)
      throw new CollectorError('CONFIG_INVALID', 'config', 'Read-only POST requires a canonical endpoint, public bounded fields and built-in extraction without discovery.');
  }
  if (source.credential_ref && (spec?.method === 'POST' || source.session_ref || source.discovery || extraction.adapter === 'plugin'))
    throw new CollectorError('CONFIG_INVALID', 'config', 'Credential references require isolated GET or HEAD with built-in extraction.');
  if (extraction.adapter !== 'plugin' && (Object.keys(extraction.fields).length === 0 || Object.keys(extraction.fields).length > 100 ||
      extraction.required_fields.some(key => !Object.hasOwn(extraction.fields, key)) ||
      (extraction.id_field && !Object.hasOwn(extraction.fields, extraction.id_field))))
    throw new CollectorError('CONFIG_INVALID', 'config', 'Required and identity fields must be defined in the extraction mapping.');
  if (extraction.adapter === 'html' || extraction.adapter === 'plugin') {
    try { const $ = load('<html><body></body></html>');
      for (const selector of [...(extraction.adapter === 'html' ? [extraction.item_selector, extraction.empty_selector, ...Object.values(extraction.fields).map(f=>f.selector)] : []), source.browser.wait_selector, source.browser.auth_selector, source.browser.challenge_selector, ...source.browser.actions.filter(a => a.type === 'click').map(a => a.selector)]) if (selector) $(selector);
    } catch { throw new CollectorError('CONFIG_INVALID', 'config', 'An extraction selector is invalid.'); }
  }
  if (source.discovery) {
    const rule = source.discovery;
    if (source.extraction.adapter === 'plugin' && (rule.link_selectors.length || rule.next_selector || rule.json_links_path || rule.json_next_path || rule.json_cursor))
      throw new CollectorError('CONFIG_INVALID', 'config', 'A plugin supplies discovery candidates; only discovery path prefixes may be configured.');
    if (source.extraction.adapter === 'feed') throw new CollectorError('CONFIG_INVALID', 'config', 'Feed discovery is not supported; entry links are metadata, not crawl targets.');
    if ((source.extraction.adapter === 'html' && (rule.json_links_path || rule.json_next_path || rule.json_cursor)) ||
      (source.extraction.adapter === 'json' && (rule.next_selector || rule.link_selectors.length)) || (rule.json_cursor && rule.json_next_path))
      throw new CollectorError('CONFIG_INVALID', 'config', 'Discovery rules must match the extraction adapter and use one pagination mechanism.');
    if (rule.include_path_prefixes.some(p => !p.startsWith('/') || p.includes('?') || p.includes('#') || new URL(p, 'https://scope.invalid').pathname !== p || p.startsWith('//')))
      throw new CollectorError('CONFIG_INVALID', 'config', 'Discovery path prefixes must be normalized absolute URL paths.');
    if (rule.json_cursor && /(token|password|passwd|secret|signature|api[-_]?key|authorization|credential)/i.test(rule.json_cursor.parameter))
      throw new CollectorError('CONFIG_INVALID', 'config', 'Cursor parameter cannot be a credential-bearing query name.');
    try { const $ = load('<html></html>'); for (const selector of [...rule.link_selectors, rule.next_selector]) if (selector) $(selector); }
    catch { throw new CollectorError('CONFIG_INVALID', 'config', 'A discovery selector is invalid.'); }
  }
  if (source.read_only_post_endpoints.some(e => ![...source.allowed_hosts, ...source.resource_hosts].includes(e.host) || new URL(e.path_prefix, 'https://scope.invalid').pathname !== e.path_prefix))
    throw new CollectorError('CONFIG_INVALID', 'config', 'POST endpoint rules must use allowed hosts and normalized path prefixes.');
  if (new Set(source.allowed_backends).size !== source.allowed_backends.length) throw new CollectorError('CONFIG_INVALID', 'config', 'allowed_backends must not repeat entries.');
  if (source.mode !== 'http' && !['html', 'plugin'].includes(source.extraction.adapter)) throw new CollectorError('CONFIG_INVALID', 'config', 'Browser and auto modes require HTML or plugin extraction.');
  // Freeze the same representation that JSON journals and CLI inputs retain.
  // Zod preserves explicitly undefined optional keys from SDK callers.
  return JSON.parse(JSON.stringify({ ...source, schema_version: '4' })) as SourceConfig;
}
export function validateRequest(input: unknown, source: SourceConfig): CollectRequest {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success || parsed.data.source_id !== source.source_id)
    throw new CollectorError('CONFIG_INVALID', 'config', 'Request must match the source schema and source_id.');
  for (const input of parsed.data.seed_urls) {
    const url = checkedUrl(input, source);
    if (source.http_request?.method === 'POST' && url.href !== source.http_request.endpoint)
      throw new CollectorError('CONFIG_INVALID', 'config', 'POST seed must match the exact read-only endpoint.');
  }
  if (new Set(parsed.data.seed_urls.map(url => checkedUrl(url, source).href)).size > source.limits.max_queued_urls)
    throw new CollectorError('CONFIG_INVALID', 'config', 'The unique seeds exceed max_queued_urls.');
  return { ...parsed.data, schema_version: '4' };
}

export function allowedMethod(method: string, url: URL, source: SourceConfig): boolean {
  return ['GET', 'HEAD'].includes(method) || method === 'POST' && (source.http_request?.method === 'POST'
    ? source.http_request.endpoint === url.href
    : source.read_only_post_endpoints.some(rule => rule.host === url.hostname && url.pathname.startsWith(rule.path_prefix)));
}
