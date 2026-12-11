import { load } from 'cheerio';
import type { SourceConfig, CollectedRecord } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import type { HttpPage } from '../backends/impit.js';
import { extractFeed } from './feed.js';
import { hash } from '../contracts/hash.js';

type Payload = CollectedRecord['payload'];
export function atPath(value: unknown, path: string[]): unknown {
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return null;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
export function extract(page: HttpPage, source: SourceConfig, run_id: string): CollectedRecord[] {
  const rule = source.extraction;
  const payloads: Payload[] = [];
  let feedIds: Array<string | null> | undefined;
  try {
    if (rule.adapter === 'html') {
      if (!['text/html', 'application/xhtml+xml'].includes(page.media_type))
        throw new CollectorError('CONTENT_INVALID', 'parse', 'HTML adapter received an unexpected media type.');
      const $ = load(page.text);
      const items = rule.item_selector ? $(rule.item_selector).toArray() : [$.root()[0]!];
      if (items.length === 0 && !(rule.empty_selector && $(rule.empty_selector).length > 0))
        throw new CollectorError('CONTENT_INVALID', 'validation', 'No items or explicit empty-result marker were found.');
      if (items.length > source.limits.max_records_per_page) throw new CollectorError('BUDGET_EXCEEDED', 'parse', 'Page exceeds the record limit.');
      for (const item of items) {
        const payload: Payload = {};
        for (const [key, field] of Object.entries(rule.fields)) {
          const element = field.selector === ':scope' ? $(item) : $(item).find(field.selector).first();
          payload[key] = element.length === 0 ? null : (field.attribute === 'text' ? element.text().replace(/\s+/g, ' ').trim() : element.attr(field.attribute) ?? null);
        }
        payloads.push(payload);
      }
    } else if (rule.adapter === 'feed') {
      const feed = extractFeed(page, source); payloads.push(...feed.payloads); feedIds = feed.ids;
    } else {
      if (!(page.media_type === 'application/json' || page.media_type.endsWith('+json')))
        throw new CollectorError('CONTENT_INVALID', 'parse', 'JSON adapter received an unexpected media type.');
      const json: unknown = JSON.parse(page.text);
      const selected = atPath(json, rule.records_path);
      if (selected === null || typeof selected !== 'object') throw new CollectorError('CONTENT_INVALID', 'validation', 'JSON records path is missing or not an object/array.');
      const items = Array.isArray(selected) ? selected : [selected];
      if (items.length > source.limits.max_records_per_page) throw new CollectorError('BUDGET_EXCEEDED', 'parse', 'Page exceeds the record limit.');
      for (const item of items) {
        if (item === null || typeof item !== 'object') throw new CollectorError('CONTENT_INVALID', 'validation', 'JSON record is not an object.');
        const payload: Payload = {};
        for (const [key, path] of Object.entries(rule.fields)) payload[key] = atPath(item, path) as Payload[string];
        payloads.push(payload);
      }
    }
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    throw new CollectorError('PARSE_ERROR', 'parse', 'The response could not be parsed using the configured adapter.');
  }
  const ids = new Set<string>();
  return payloads.map((payload, index) => {
    for (const key of rule.required_fields) {
      const value = payload[key];
      if (value === null || value === undefined || (typeof value === 'string' && !value.trim()))
        throw new CollectorError('CONTENT_INVALID', 'validation', 'A required extracted field is missing or blank.');
    }
    let source_record_id: string | null = null;
    const identity = rule.id_field ? payload[rule.id_field] : feedIds?.[index];
    if (rule.id_field || identity !== undefined && identity !== null) {
      const value = identity;
      if (!['string', 'number'].includes(typeof value) || (typeof value === 'string' && !value.trim()))
        throw new CollectorError('CONTENT_INVALID', 'validation', 'The configured identity field must be a nonempty string or number.');
      source_record_id = String(value);
      if (ids.has(source_record_id)) throw new CollectorError('CONTENT_INVALID', 'validation', 'A page contains duplicate source record IDs.');
      ids.add(source_record_id);
    }
    return { schema_version: '4', run_id, source_id: source.source_id, source_record_id,
      record_key: hash(source_record_id === null ? [source.source_id, 'url-position', page.url, index] : [source.source_id, 'id', source_record_id]),
      url: page.url, collected_at: new Date().toISOString(), published_at: null, content_hash: hash(payload), payload };
  });
}
