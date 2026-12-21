import { parseResponseJson } from './response-json.js';
import { htmlNamespace, loadDocument } from './html.js';
import type { SourceConfig, CollectedRecord } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import type { HttpPage } from '../backends/impit.js';
import { extractFeed } from './feed.js';
import { makeRecords } from './records.js';

type Payload = CollectedRecord['payload'];
export function atPath(value: unknown, path: string[]): unknown {
  for (const key of path) {
    // Only serialized members and array indices are data. An array's own,
    // non-enumerable length must not become a field, record ID or cursor.
    if (value === null || typeof value !== 'object' || !Object.prototype.propertyIsEnumerable.call(value, key)) return null;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
export function extract(page: HttpPage, source: SourceConfig, run_id: string): CollectedRecord[] {
  const rule = source.extraction;
  if (rule.adapter === 'plugin') throw new CollectorError('CAPABILITY_UNAVAILABLE', 'parse', 'Plugin extraction requires a registered worker.');
  const payloads: Payload[] = [];
  let feedIds: Array<string | null> | undefined;
  try {
    if (rule.adapter === 'html') {
      if (!['text/html', 'application/xhtml+xml'].includes(page.media_type))
        throw new CollectorError('CONTENT_INVALID', 'parse', 'HTML adapter received an unexpected media type.');
      const $ = loadDocument(page.text);
      const root = $.root();
      const items = rule.item_selector ? root.find(rule.item_selector).toArray() : [root[0]!];
      if (items.length === 0 && !(rule.empty_selector && root.find(rule.empty_selector).length > 0))
        throw new CollectorError('CONTENT_INVALID', 'validation', 'No items or explicit empty-result marker were found.');
      if (items.length > source.limits.max_records_per_page) throw new CollectorError('BUDGET_EXCEEDED', 'parse', 'Page exceeds the record limit.');
      for (const item of items) {
        const payload: Payload = {};
        for (const [key, field] of Object.entries(rule.fields)) {
          const element = field.selector === ':scope' ? $(item) : $(item).find(field.selector).first();
          const node = element[0];
          if (!node) payload[key] = null;
          else if (field.attribute === 'text') payload[key] = element.text().replace(/\s+/g, ' ').trim();
          else if ('attribs' in node) {
            // Cheerio's attr(name) supplies form defaults and replaces boolean
            // values with their names. Read the parsed content attribute itself.
            const name = node.namespace === htmlNamespace
              ? field.attribute.replace(/[A-Z]/g, letter => letter.toLowerCase()) : field.attribute;
            payload[key] = Object.hasOwn(node.attribs, name) ? node.attribs[name]! : null;
          } else payload[key] = null;
        }
        payloads.push(payload);
      }
    } else if (rule.adapter === 'feed') {
      const feed = extractFeed(page, source); payloads.push(...feed.payloads); feedIds = feed.ids;
    } else {
      if (!(page.media_type === 'application/json' || page.media_type.endsWith('+json')))
        throw new CollectorError('CONTENT_INVALID', 'parse', 'JSON adapter received an unexpected media type.');
      const json: unknown = parseResponseJson(page.text);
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
  return makeRecords(page.url, source, run_id, payloads, rule.id_field ? payloads.map(p => p[rule.id_field!]) : feedIds, !!rule.id_field);
}
