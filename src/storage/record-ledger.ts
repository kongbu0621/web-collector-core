import { isDeepStrictEqual } from 'node:util';
import { atPath } from '../adapters/extract.js';
import { pageRecordKey, recordIdentity } from '../adapters/records.js';
import { headMembers } from '../config/index.js';
import type { CollectedRecord, PageResult, SourceConfig } from '../contracts/schemas.js';
import { storageFailure } from './storage-owner.js';

type PageRows = {
  max: number; total: number; seen: number;
  // For feeds, identified holds RSS-compatible keys. A partial projection
  // can qualify for both sets, but a single response cannot mix formats.
  identified: Set<string>; atomIds?: Set<string>; slots?: Uint8Array;
  headStatuses?: Set<number>;
  key: ReturnType<typeof pageRecordKey>;
};

// A content hash binds the stored payload, but two fields copied from the
// same input must also agree. Compile at most one comparison per field.
function projectionChecks(rule: SourceConfig['extraction']) {
  const checks: { field: string; parent: string; suffix: string[] }[] = [];
  if (rule.adapter === 'plugin') return checks;
  const paths: [string, string[]][] = rule.adapter === 'json' ? Object.entries(rule.fields)
    : rule.adapter === 'feed' ? Object.entries(rule.fields).map(([key, field]) => [key, [field]])
    : Object.entries(rule.fields).map(([key, field]) => [key, [field.selector, field.attribute]]);
  const mapped: [string, string[]][] = [];
  // Shorter paths first, independent of configuration order. Exact aliases
  // take priority over ancestors. Only JSON paths can have strict prefixes.
  for (const [field, path] of paths.sort((a, b) => a[1].length - b[1].length)) {
    const parent = mapped.findLast(([, prefix]) => prefix.every((part, i) => part === path[i]));
    if (parent) checks.push({ field, parent: parent[0], suffix: path.slice(parent[1].length) });
    mapped.push([field, path]);
  }
  return checks;
}

function matchesProjection(parent: unknown, suffix: string[], value: unknown): boolean {
  if (isDeepStrictEqual(atPath(parent, suffix), value)) return true;
  // Older runs could select the actual length of an array. The current
  // adapter returns null. Neither exception applies to an object's own key.
  if (suffix.at(-1) !== 'length') return false;
  const container = atPath(parent, suffix.slice(0, -1));
  return Array.isArray(container) && value === container.length;
}

function htmlColumns(rule: SourceConfig['extraction']) {
  if (rule.adapter !== 'html') return [];
  const fields = Object.entries(rule.fields);
  const texts = new Map<string, string>();
  for (const [name, field] of fields)
    if (field.attribute === 'text') texts.set(field.selector, name);
  return fields.map(([name, { selector, attribute }]) => ({
    name, text: attribute === 'text', textColumn: texts.get(selector),
    scope: selector === ':scope', document: selector === ':scope' && !rule.item_selector
  }));
}

// Both feed adapters store the serialized HTTP(S) URL, even for relative
// references. Check its shape without resolving it against a new base.
function feedLink(value: string): boolean {
  return value.length <= 8192 && !/[^\x21-\x7e]/.test(value) && /^https?:\/\/[^/?#@\\]+\//.test(value);
}

// Use normalized names, not the caller's column labels. An unselected field
// is unknown (undefined), whereas a projected null records an absent value.
function checkFeedFields(fields: [string, string][], payload: CollectedRecord['payload'], automaticId?: string | null) {
  if (Object.keys(payload).length !== fields.length) throw storageFailure();
  const row: Record<string, string | null | undefined> = {};
  let atomCategory = false;
  for (const [key, field] of fields) {
    if (!Object.hasOwn(payload, key)) throw storageFailure();
    const value = payload[key];
    if (field === 'authors' || field === 'categories') {
      if (!Array.isArray(value)) throw storageFailure();
      for (const item of value) {
        if (typeof item !== 'string') throw storageFailure();
        if (!item || item.trim() !== item) {
          if (field === 'authors') throw storageFailure();
          atomCategory = true; // Only Atom preserves empty or padded terms.
        }
      }
    } else {
      if (value !== null) {
        if (typeof value !== 'string') throw storageFailure();
        if (field === 'link' || field === 'content_url') {
          if (!feedLink(value)) throw storageFailure();
        } else if (field !== 'id' && field !== 'content_type' && (!value || value.trim() !== value)) {
          throw storageFailure();
        }
      }
      row[field] = value;
    }
  }
  if (automaticId !== undefined) {
    if (row.id !== undefined && row.id !== automaticId) throw storageFailure();
    row.id = automaticId;
  }
  // Native IDs strip only XML whitespace. A custom identity may instead
  // come from an untrimmed attribute such as atom:content/@type.
  if (row.id != null && (!row.id.trim() || /^[ \t\r\n]|[ \t\r\n]$/.test(row.id))) throw storageFailure();
  if (row.content != null && (row.content_url != null || row.content_type === null)) throw storageFailure();
  // A single source can serve both formats. Reject a partial projection
  // only if neither RSS nor Atom could have produced it.
  const atom = row.id !== null && row.updated !== null;
  const rss = !atomCategory && row.updated == null && row.content_url == null &&
    (row.content_type === undefined || row.content_type === 'html') &&
    (row.id !== null || row.link == null) &&
    // Without a title, RSS requires a description, which also supplies
    // fallback content even when the summary column was not selected.
    (row.title !== null || (row.summary !== null && row.content !== null)) &&
    (row.summary == null || row.content !== null);
  return { rss, atom };
}

// Pages count all extracted rows. Only fresh (key, content hash) pairs enter
// records, so the sum of page counts is an upper bound, not an equality.
export class RecordLedger {
  private readonly pages = new Map<string, PageRows>();
  private positions?: { page: PageRows; keys: Map<string, number> };
  // Preserve insertion order across a recovery boundary within the same P1.
  private readonly fresh = new Map<string, number | null>();
  private readonly sourceIds = new Set<string>();
  private readonly sourceAtomIds = new Set<string>();
  private canBeRss = true;
  private canBeAtom = true;
  private ordinal = 0;
  private readonly htmlFields: ReturnType<typeof htmlColumns>;
  private readonly feedFields: [string, string][];
  private readonly projections: ReturnType<typeof projectionChecks>;
  private readonly jsonFields: string[];
  private readonly headFields: [string, string[]][];
  private readonly projectsHeadStatus: boolean;
  private freshHeadStatus?: number;

  constructor(private readonly source: SourceConfig, private readonly count: number) {
    const rule = source.extraction;
    this.htmlFields = htmlColumns(rule);
    this.feedFields = rule.adapter === 'feed' ? Object.entries(rule.fields) : [];
    // A JSON path of [] selects the whole HEAD metadata object. A field
    // named "status" may instead select an unrelated header.
    this.headFields = source.http_request?.method === 'HEAD' && rule.adapter === 'json' ? Object.entries(rule.fields) : [];
    this.projections = this.headFields.length ? [] : projectionChecks(rule);
    this.jsonFields = rule.adapter === 'json' && !this.headFields.length ? Object.keys(rule.fields) : [];
    this.projectsHeadStatus = this.headFields.some(([, path]) => !path.length || (path.length === 1 && path[0] === 'status'));
  }

  private checkHtmlFields(payload: CollectedRecord['payload']): void {
    if (Object.keys(payload).length !== this.htmlFields.length) throw storageFailure();
    for (const { name, text, textColumn, scope, document } of this.htmlFields) {
      if (!Object.hasOwn(payload, name)) throw storageFailure();
      const value = payload[name];
      if (value !== null && typeof value !== 'string') throw storageFailure();
      if (text) {
        // A matched node with no text yields '', never null. Only literal
        // :scope is guaranteed to match the item across older releases.
        if (value === null ? scope : /^ | $|  |[^\S ]/.test(value)) throw storageFailure();
      } else if (value !== null && (document || (textColumn !== undefined && payload[textColumn] === null))) {
        // The document has no attributes. A present attribute (even '')
        // also proves the same selector matched for a projected text field.
        throw storageFailure();
      }
    }
  }

  private checkHeadFields(payload: CollectedRecord['payload']): void {
    if (Object.keys(payload).length !== this.headFields.length) throw storageFailure();
    // Only projections of this row must agree. Another response at the
    // same URL may legitimately change or omit any of the three headers.
    const headers = new Map<string, string | null>();
    const observe = (name: string, value: unknown) => {
      if (name === 'status') {
        if (typeof value !== 'number' || (this.freshHeadStatus !== undefined && value !== this.freshHeadStatus))
          throw storageFailure();
        this.freshHeadStatus = value;
      } else {
        if ((value !== null && typeof value !== 'string') || (headers.has(name) && headers.get(name) !== value))
          throw storageFailure();
        headers.set(name, value);
      }
    };
    for (const [key, path] of this.headFields) {
      if (!Object.hasOwn(payload, key)) throw storageFailure();
      const value = payload[key];
      if (!path.length) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== headMembers.length)
          throw storageFailure();
        for (const name of headMembers) observe(name, value[name]);
      } else if (path.length === 1 && headMembers.includes(path[0]!)) {
        observe(path[0]!, value);
      } else if (value !== null) {
        // atPath returns null for unknown fields and paths below scalars.
        throw storageFailure();
      }
    }
  }

  // Short reads need the same checks without building a record ledger.
  // Only successful pages contribute a response URL to the ledger.
  static checkPage(result: PageResult, source: SourceConfig, total: number): string | undefined {
    const { final_url: url, record_count: n, http_status: status, error } = result;
    if (result.page_status !== 'success') {
      if (n !== 0 || !error || error.attempt_count !== result.attempt_count || error.backend !== result.backend ||
          (result.validation !== 'invalid' && result.validation !== 'not_run')) throw storageFailure();
      return;
    }
    if (!url || status === null || status < 200 || status >= 300 || error || result.validation !== (n ? 'valid' : 'valid_empty') ||
        !Number.isSafeInteger(n) || n < 0 || n > source.limits.max_records_per_page || n > total) throw storageFailure();
    const rule = source.extraction;
    if (rule.adapter === 'html' && (rule.item_selector ? !n && !rule.empty_selector : n !== 1))
      throw storageFailure();
    return url;
  }

  include(result: PageResult): void {
    const url = RecordLedger.checkPage(result, this.source, this.count);
    if (!url) return;
    const n = result.record_count;
    // Match pageRecordKey: only GET identities can be reused at another URL.
    const shared = (this.source.http_request?.method ?? 'GET') === 'GET';
    const page: PageRows = this.pages.get(url) ?? { max: 0, total: 0, seen: 0,
      identified: shared ? this.sourceIds : new Set<string>(), key: pageRecordKey(this.source, url) };
    if (this.feedFields.length) page.atomIds ??= shared ? this.sourceAtomIds : new Set<string>();
    page.max = Math.max(page.max, n);
    page.total += n;
    this.pages.set(url, page);
  }

  accept(rowId: unknown, record: CollectedRecord): void {
    const page = this.pages.get(record.url);
    if (rowId !== ++this.ordinal || !page || page.seen >= page.total ||
        this.fresh.size >= page.max || this.fresh.has(record.record_key)) throw storageFailure();
    const rule = this.source.extraction;
    const field = rule.adapter === 'plugin' ? undefined : rule.id_field;
    const mixed = rule.adapter === 'feed' || rule.adapter === 'plugin';
    const id = record.source_record_id;
    if (this.htmlFields.length) this.checkHtmlFields(record.payload);
    const feed = rule.adapter === 'feed' ? checkFeedFields(this.feedFields, record.payload, field ? undefined : id) : undefined;
    if (feed) {
      // All entries in one response share one XML root, including entries
      // delivered on opposite sides of an interruption.
      this.canBeRss &&= feed.rss;
      this.canBeAtom &&= feed.atom;
      if (!this.canBeRss && !this.canBeAtom) throw storageFailure();
    }
    if (this.headFields.length) this.checkHeadFields(record.payload);
    const payload = record.payload;
    if (this.jsonFields.length && rule.adapter === 'json') {
      if (Object.keys(payload).length !== this.jsonFields.length) throw storageFailure();
      for (const key of this.jsonFields) {
        if (!Object.hasOwn(payload, key) ||
            (!rule.fields[key]!.length && (payload[key] === null || typeof payload[key] !== 'object')))
          throw storageFailure();
      }
    }
    for (const { field, parent, suffix } of this.projections) {
      if (!Object.hasOwn(payload, field) || !Object.hasOwn(payload, parent) ||
          !matchesProjection(payload[parent], suffix, payload[field])) throw storageFailure();
    }
    // Historical payloads can contain already-rounded numeric IDs. Validate
    // their stored spelling without pretending that the lost digits exist.
    const raw = field ? record.payload[field] : mixed ? id : null;
    const value = typeof raw === 'number' ? String(raw) : raw;
    let expected: string | null;
    try { expected = recordIdentity(this.source, record.payload, value, !!field); }
    catch { throw storageFailure(); }
    if (expected !== id) throw storageFailure();

    let index: number | null = null;
    if (id !== null) {
      if (record.record_key !== page.key(id, page.seen)) throw storageFailure();
      // Deduplication compares the projected row. Its own values determine
      // reuse, even when other entries disambiguate the original page.
      const limit = this.source.limits.max_records_per_page;
      if (feed?.rss !== false && page.identified.size < limit) page.identified.add(record.record_key);
      if (feed?.atom && page.atomIds && page.atomIds.size < limit) page.atomIds.add(record.record_key);
    } else if (!mixed && page.total === page.max) {
      index = page.seen;
      if (record.record_key !== page.key(null, index)) throw storageFailure();
    } else {
      // Feed/plugin IDs may be absent on individual rows. Redirects can put
      // several pages at the same URL, and deduplication leaves index gaps.
      // Keep possible positions for just the current URL, never all records.
      if (this.positions?.page !== page) {
        const keys = new Map<string, number>();
        for (let i = 0; i < page.max; i++) keys.set(page.key(null, i), i);
        this.positions = { page, keys };
      }
      const position = this.positions.keys.get(record.record_key);
      if (position === undefined) throw storageFailure();
      index = position;
    }
    this.fresh.set(record.record_key, index);
    page.seen++;
  }

  completePage(result: PageResult): void {
    const { final_url: url, record_count: count, http_status: status } = result;
    if (!url) throw storageFailure();
    const page = this.pages.get(url);
    if (!page || count > page.max) throw storageFailure();
    // A fresh HEAD row belongs to this response. Deduplication can only
    // reuse a status already seen at this final URL in delivery order.
    if (this.projectsHeadStatus) {
      if (status === null || (this.fresh.size ? this.freshHeadStatus !== status : !page.headStatuses?.has(status)))
        throw storageFailure();
      (page.headStatuses ??= new Set()).add(status);
      this.freshHeadStatus = undefined;
    }
    // Between two fresh positional rows, every fresh ID needs a slot, and
    // every slot without an earlier positional key needs an ID. The same ID
    // can meet both requirements, but cannot fill two slots on this page.
    let start = 0, ids = 0, required = 0;
    const gap = (end: number) => {
      if (end < start + ids || end > count) throw storageFailure();
      let missing = end - start;
      if (page.slots) for (let i = start; i < end; i++) missing -= page.slots[i]!;
      required += Math.max(ids, missing);
      ids = 0;
    };
    for (const index of this.fresh.values()) {
      if (index === null) { ids++; continue; }
      gap(index);
      (page.slots ??= new Uint8Array(page.max))[index] = 1;
      start = index + 1;
    }
    gap(count);
    let possible = required <= page.identified.size;
    if (page.atomIds) {
      // Atom entries always have IDs. Only RSS can reuse positional slots.
      possible = (this.canBeRss && possible) || (this.canBeAtom && count <= page.atomIds.size);
      this.canBeRss = this.canBeAtom = true;
    }
    if (!possible) throw storageFailure();
    this.fresh.clear();
  }

  finish(highWaterMark: unknown): void {
    // Each insert is fresh, in a page transaction. The collector never
    // deletes individual rows. The sequence also detects a lost final suffix.
    if (this.ordinal !== this.count || (highWaterMark ?? 0) !== this.count) throw storageFailure();
  }
}
