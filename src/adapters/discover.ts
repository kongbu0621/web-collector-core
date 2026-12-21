import { ExactNumber, parseResponseJson } from './response-json.js';
import { htmlNamespace, linkHref, loadDocument } from './html.js';
import { checkedUrl } from '../config/index.js';
import type { SourceConfig, DiscoveryStats } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { requestKey } from '../contracts/request-key.js';
import type { HttpPage } from '../backends/impit.js';
import { atPath } from './extract.js';

export const emptyDiscovery = (): DiscoveryStats => ({ enqueued: 0, duplicates: 0, excluded_scope: 0, invalid_urls: 0,
  depth_limited: 0, queue_limited: 0, link_limited: 0, pagination_rejected: 0, pagination_loops: 0 });
export interface DiscoveredUrl { url: string; kind: 'next' | 'link' }
export interface DiscoveryBatch { urls: DiscoveredUrl[]; stats: DiscoveryStats; final_key: string }

// URLSearchParams.set reserializes unrelated fields, changing both the HTTP
// target and its request key. Replace only the configured ASCII field.
function cursorUrl(current: string, parameter: string, value: string): string {
  if (/[\uD800-\uDFFF]/u.test(value))
    throw new CollectorError('CONTENT_INVALID', 'discovery', 'JSON cursor contains an unpaired surrogate.');
  const url = new URL(current);
  const prior = url.searchParams.getAll(parameter);
  if (prior.length === 1 && prior[0] === value) return url.href;
  const pair = new URLSearchParams([[parameter, value]]).toString();
  const fields: string[] = [];
  let replaced = false;
  for (const field of url.search ? url.search.slice(1).split('&') : []) {
    const key = field.split('=', 1)[0]!;
    // Only ASCII escapes can contribute to a valid parameter name. Leave
    // even malformed escapes on unrelated fields byte-for-byte intact.
    if (key.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))) !== parameter) {
      fields.push(field);
    } else if (!replaced) {
      fields.push(pair);
      replaced = true;
    }
  }
  if (!replaced) fields.push(pair);
  url.search = '?' + fields.join('&');
  return url.href;
}

function validTargetText(input: unknown): input is string {
  if (typeof input !== 'string') return false;
  // Match the seed and adapter schemas' code point limit without allocating
  // an array for a potentially large string from the response.
  if (input.length > 8192) {
    let count = 0;
    for (const _ of input) if (++count > 8192) return false;
  }
  // URL strips leading and trailing C0 controls and space. An empty relative
  // reference resolves to the base, while non-ASCII spaces are path data.
  // Reject lone surrogates before URL can replace them with U+FFFD.
  return /[^\x00-\x20]/.test(input) && !/[\uD800-\uDFFF]/u.test(input);
}

function resolveTarget(base: string, input: unknown): URL | null {
  if (!validTargetText(input)) return null;
  try {
    const url = new URL(input, base);
    return url.href.length <= 8192 ? url : null;
  } catch { return null; }
}

function acceptTarget(result: DiscoveryBatch, source: SourceConfig, url: URL | null, kind: DiscoveredUrl['kind']): void {
  const reject = (reason: 'invalid_urls' | 'excluded_scope') => {
    result.stats[reason]++;
    if (kind === 'next') result.stats.pagination_rejected++;
  };
  if (!url) return reject('invalid_urls');
  try { checkedUrl(url.href, source); } catch { return reject('excluded_scope'); }
  const prefixes = source.discovery?.include_path_prefixes;
  if (prefixes && !prefixes.some(prefix => url.pathname.startsWith(prefix))) return reject('excluded_scope');
  result.urls.push({ url: url.href, kind });
}

function acceptNext(result: DiscoveryBatch, source: SourceConfig, base: string, candidates: Set<string>): number {
  if (!candidates.size) return 0;
  // Compare the same href used by the queue. A malformed reference cannot
  // establish equivalence with a different spelling, even after URL cleanup.
  let target: URL | null = null;
  for (const input of candidates) {
    const url = resolveTarget(base, input);
    if (candidates.size > 1 && (!url || (target && target.href !== url.href)))
      throw new CollectorError('CONTENT_INVALID', 'discovery', source.extraction.adapter === 'plugin'
        ? 'The adapter returned multiple different next-page targets.'
        : 'The next-page selector has multiple different targets.');
    target = url;
  }
  // One control consumes one slot even if its target is rejected.
  acceptTarget(result, source, target, 'next');
  return 1;
}

export function discover(page: HttpPage, source: SourceConfig): DiscoveryBatch {
  const result: DiscoveryBatch = { urls: [], stats: emptyDiscovery(), final_key: requestKey(source, page.url) };
  const rule = source.discovery; if (!rule) return result;
  let base = page.url;
  const accept = (input: unknown, kind: DiscoveredUrl['kind']) => acceptTarget(result, source, resolveTarget(base, input), kind);
  try {
    if (source.extraction.adapter === 'html') {
      const { $, css } = loadDocument(page.text);
      const root = $.root();
      const baseHref = root.find('base[href]').filter((_, node) => node.namespace === htmlNamespace).first().attr('href');
      if (baseHref) { try { base = new URL(baseHref, page.url).href; } catch { throw new CollectorError('CONTENT_INVALID', 'discovery', 'Page base URL is invalid.'); } }
      const next = new Set<string>();
      if (rule.next_selector) root.find(css(rule.next_selector)).each((_, element) => { next.add(linkHref(element) ?? ''); });
      let examined = acceptNext(result, source, base, next);
      for (const selector of rule.link_selectors) {
        const elements = root.find(css(selector)).toArray();
        for (const element of elements) {
          if (examined++ >= source.limits.max_links_per_page) { result.stats.link_limited++; continue; }
          accept(linkHref(element), 'link');
        }
      }
    } else {
      const json: unknown = parseResponseJson(page.text, 'discovery');
      let examined = 0;
      if (rule.json_next_path) {
        const next = atPath(json, rule.json_next_path);
        if (next !== null && next !== '') {
          examined++;
          if (typeof next !== 'string') throw new CollectorError('CONTENT_INVALID', 'discovery', 'JSON next-page value must be a URL string or null.');
          accept(next, 'next');
        }
      } else if (rule.json_cursor) {
        const value = atPath(json, rule.json_cursor.path);
        const cursor = value instanceof ExactNumber ? value.toString() : value;
        if (cursor !== null && cursor !== '') {
          examined++;
          if (!['string','number'].includes(typeof cursor) || (typeof cursor === 'number' && !Number.isFinite(cursor)) || String(cursor).length > 2048)
            throw new CollectorError('CONTENT_INVALID', 'discovery', 'JSON cursor must be a bounded string, number or null.');
          accept(cursorUrl(page.url, rule.json_cursor.parameter, String(cursor)), 'next');
        }
      }
      if (rule.json_links_path) {
        const links = atPath(json, rule.json_links_path);
        if (!Array.isArray(links)) throw new CollectorError('CONTENT_INVALID', 'discovery', 'JSON links path must contain an array.');
        const room = source.limits.max_links_per_page - examined;
        result.stats.link_limited += Math.max(0, links.length - room);
        for (const link of links.slice(0, room)) accept(link, 'link');
      }
    }
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    throw new CollectorError('PARSE_ERROR', 'discovery', 'Configured page discovery could not be parsed.');
  }
  return result;
}

// Plugins only return candidates. The core retains all URL/scope/pagination decisions.
export function discoverPlugin(page: HttpPage, source: SourceConfig, candidates: DiscoveredUrl[]): DiscoveryBatch {
  const result: DiscoveryBatch = { urls: [], stats: emptyDiscovery(), final_key: requestKey(source, page.url) };
  const next = new Set<string>();
  for (const candidate of candidates) if (candidate.kind === 'next') next.add(candidate.url);
  let examined = acceptNext(result, source, page.url, next);
  for (const candidate of candidates) {
    if (candidate.kind !== 'link') continue;
    if (examined++ >= source.limits.max_links_per_page) { result.stats.link_limited++; continue; }
    acceptTarget(result, source, resolveTarget(page.url, candidate.url), 'link');
  }
  return result;
}
