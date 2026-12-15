import { pageRecordKey, recordIdentity } from '../adapters/records.js';
import type { CollectedRecord, PageResult, SourceConfig } from '../contracts/schemas.js';
import { storageFailure } from './storage-owner.js';

type PageRows = {
  max: number; total: number; seen: number;
  identified: Set<string>; slots?: Uint8Array;
  key: ReturnType<typeof pageRecordKey>;
};

// Pages count all extracted rows. Only fresh (key, content hash) pairs enter
// records, so the sum of page counts is an upper bound, not an equality.
export class RecordLedger {
  private readonly pages = new Map<string, PageRows>();
  private positions?: { page: PageRows; keys: Map<string, number> };
  // Preserve insertion order across a recovery boundary within the same P1.
  private readonly fresh = new Map<string, number | null>();
  private readonly sourceIds = new Set<string>();
  private ordinal = 0;
  private readonly feedIds: string[];

  constructor(private readonly source: SourceConfig, private readonly count: number) {
    const rule = source.extraction;
    // Each projection of the normalized feed ID independently witnesses the
    // automatic identity. An explicit id_field may select a different value.
    this.feedIds = rule.adapter === 'feed' && !rule.id_field
      ? Object.keys(rule.fields).filter(key => rule.fields[key] === 'id') : [];
  }

  // Short reads need the same checks without building a record ledger.
  // Only successful pages contribute a response URL to the ledger.
  static checkPage(result: PageResult, limit: number, total: number): string | undefined {
    const { final_url: url, record_count: n, http_status: status, error } = result;
    if (result.page_status !== 'success') {
      if (n !== 0 || !error || error.attempt_count !== result.attempt_count || error.backend !== result.backend ||
          (result.validation !== 'invalid' && result.validation !== 'not_run')) throw storageFailure();
      return;
    }
    if (!url || status === null || status < 200 || status >= 300 || error || result.validation !== (n ? 'valid' : 'valid_empty') ||
        !Number.isSafeInteger(n) || n < 0 || n > limit || n > total) throw storageFailure();
    return url;
  }

  include(result: PageResult): void {
    const url = RecordLedger.checkPage(result, this.source.limits.max_records_per_page, this.count);
    if (!url) return;
    const n = result.record_count;
    // Match pageRecordKey: only GET identities can be reused at another URL.
    const shared = (this.source.http_request?.method ?? 'GET') === 'GET';
    const page = this.pages.get(url) ?? { max: 0, total: 0, seen: 0,
      identified: shared ? this.sourceIds : new Set<string>(), key: pageRecordKey(this.source, url) };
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
    for (const key of this.feedIds)
      if (!Object.hasOwn(record.payload, key) || record.payload[key] !== id) throw storageFailure();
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
      // No page can require more distinct identities than this limit.
      if (page.identified.size < this.source.limits.max_records_per_page) page.identified.add(record.record_key);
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

  completePage(url: string, count: number): void {
    const page = this.pages.get(url);
    if (!page || count > page.max) throw storageFailure();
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
    if (required > page.identified.size) throw storageFailure();
    this.fresh.clear();
  }

  finish(highWaterMark: unknown): void {
    // Each insert is fresh, in a page transaction. The collector never
    // deletes individual rows. The sequence also detects a lost final suffix.
    if (this.ordinal !== this.count || (highWaterMark ?? 0) !== this.count) throw storageFailure();
  }
}
