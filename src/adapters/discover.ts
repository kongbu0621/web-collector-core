import { parseResponseJson } from './response-json.js';
import { load } from 'cheerio';
import { checkedUrl } from '../config/index.js';
import type { SourceConfig, DiscoveryStats } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { hash } from '../contracts/hash.js';
import type { HttpPage } from '../backends/impit.js';
import { atPath } from './extract.js';

export const emptyDiscovery = (): DiscoveryStats => ({ enqueued: 0, duplicates: 0, excluded_scope: 0, invalid_urls: 0,
  depth_limited: 0, queue_limited: 0, link_limited: 0, pagination_rejected: 0, pagination_loops: 0 });
export interface DiscoveredUrl { url: string; kind: 'next' | 'link' }
export interface DiscoveryBatch { urls: DiscoveredUrl[]; stats: DiscoveryStats; final_key: string }
export function discover(page: HttpPage, source: SourceConfig): DiscoveryBatch {
  const result: DiscoveryBatch = { urls: [], stats: emptyDiscovery(), final_key: hash([source.source_id, 'GET', page.url]) };
  const rule = source.discovery; if (!rule) return result;
  let base = page.url;
  const accept = (input: unknown, kind: DiscoveredUrl['kind']) => {
    const rejected = () => { if (kind === 'next') result.stats.pagination_rejected++; };
    if (typeof input !== 'string' || input.length > 8192 || !input.trim()) { result.stats.invalid_urls++; rejected(); return; }
    let url: URL;
    try { url = new URL(input, base); } catch { result.stats.invalid_urls++; rejected(); return; }
    if (url.href.length > 8192) { result.stats.invalid_urls++; rejected(); return; }
    try { checkedUrl(url.href, source); } catch { result.stats.excluded_scope++; rejected(); return; }
    if (!rule.include_path_prefixes.some(prefix => url.pathname.startsWith(prefix))) { result.stats.excluded_scope++; rejected(); return; }
    result.urls.push({ url: url.href, kind });
  };
  try {
    if (source.extraction.adapter === 'html') {
      const $ = load(page.text); const baseHref = $('base[href]').first().attr('href');
      if (baseHref) { try { base = new URL(baseHref, page.url).href; } catch { throw new CollectorError('CONTENT_INVALID', 'discovery', 'Page base URL is invalid.'); } }
      const next: string[] = rule.next_selector ? $(rule.next_selector).toArray().map(e => $(e).attr('href') ?? '') : [];
      const uniqueNext = [...new Set(next)];
      if (uniqueNext.length > 1) throw new CollectorError('CONTENT_INVALID', 'discovery', 'The next-page selector has multiple different targets.');
      // A matched element without a target is invalid pagination, not evidence
      // that the listing has ended. Keep it for the rejection counters.
      if (uniqueNext.length) accept(uniqueNext[0], 'next');
      let examined = uniqueNext.length;
      for (const selector of rule.link_selectors) {
        const elements = $(selector).toArray();
        for (const element of elements) {
          if (examined++ >= source.limits.max_links_per_page) { result.stats.link_limited++; continue; }
          accept($(element).attr('href'), 'link');
        }
      }
    } else {
      const json: unknown = parseResponseJson(page.text);
      let examined = 0;
      if (rule.json_next_path) {
        const next = atPath(json, rule.json_next_path);
        if (next !== null && next !== '') {
          examined++;
          if (typeof next !== 'string') throw new CollectorError('CONTENT_INVALID', 'discovery', 'JSON next-page value must be a URL string or null.');
          accept(next, 'next');
        }
      } else if (rule.json_cursor) {
        const cursor = atPath(json, rule.json_cursor.path);
        if (cursor !== null && cursor !== '') {
          examined++;
          if (!['string','number'].includes(typeof cursor) || (typeof cursor === 'number' && !Number.isFinite(cursor)) || String(cursor).length > 2048)
            throw new CollectorError('CONTENT_INVALID', 'discovery', 'JSON cursor must be a bounded string, number or null.');
          const next = new URL(page.url); next.searchParams.set(rule.json_cursor.parameter, String(cursor)); accept(next.href, 'next');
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
  const result: DiscoveryBatch = {urls:[],stats:emptyDiscovery(),final_key:hash([source.source_id,'GET',page.url])};
  const next = candidates.filter(candidate => candidate.kind === 'next');
  if (new Set(next.map(candidate => candidate.url)).size > 1)
    throw new CollectorError('CONTENT_INVALID','discovery','The adapter returned multiple different next-page targets.');
  // Pagination has priority over ordinary links, matching built-in discovery.
  const ordered = [...next, ...candidates.filter(candidate => candidate.kind === 'link')];
  for (let index = 0; index < ordered.length; index++) {
    const candidate = ordered[index]!;
    const rejected = () => {if(candidate.kind === 'next')result.stats.pagination_rejected++;};
    if(index >= source.limits.max_links_per_page){result.stats.link_limited++;rejected();continue;}
    let url: URL;
    try {if(!candidate.url.trim())throw new Error();url=new URL(candidate.url,page.url);if(url.href.length>8192)throw new Error();}
    catch {result.stats.invalid_urls++;rejected();continue;}
    try {checkedUrl(url.href,source);if(!(source.discovery?.include_path_prefixes ?? ['/']).some(prefix => url.pathname.startsWith(prefix)))throw new Error();}
    catch {result.stats.excluded_scope++;rejected();continue;}
    result.urls.push({url:url.href,kind:candidate.kind});
  }
  return result;
}
