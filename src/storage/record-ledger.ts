import { pageRecordKey, recordIdentity } from '../adapters/records.js';
import type { CollectedRecord, PageResult, SourceConfig } from '../contracts/schemas.js';
import { storageFailure } from './storage-owner.js';

type PageRows = {
  max: number; total: number; seen: number; positional: number;
  key: ReturnType<typeof pageRecordKey>;
};

// Pages count all extracted rows. Only fresh (key, content hash) pairs enter
// records, so the sum of page counts is an upper bound, not an equality.
export class RecordLedger {
  private readonly pages = new Map<string, PageRows>();
  private positions?: { page: PageRows; keys: Set<string> };
  private ordinal = 0;
  private identified = 0;
  private readonly feedIds: string[];

  constructor(private readonly source: SourceConfig, private readonly count: number) {
    const rule = source.extraction;
    // Each projection of the normalized feed ID independently witnesses the
    // automatic identity. An explicit id_field may select a different value.
    this.feedIds = rule.adapter === 'feed' && !rule.id_field
      ? Object.keys(rule.fields).filter(key => rule.fields[key] === 'id') : [];
  }

  include(result: PageResult): void {
    const { final_url: url, record_count: n, http_status: status, error } = result;
    if (result.page_status !== 'success') {
      if (n !== 0 || !error || error.attempt_count !== result.attempt_count || error.backend !== result.backend ||
          (result.validation !== 'invalid' && result.validation !== 'not_run')) throw storageFailure();
      return;
    }
    if (!url || status === null || status < 200 || status >= 300 || error || result.validation !== (n ? 'valid' : 'valid_empty') ||
        !Number.isSafeInteger(n) || n < 0 || n > this.source.limits.max_records_per_page || n > this.count)
      throw storageFailure();
    const page = this.pages.get(url) ?? { max: 0, total: 0, seen: 0, positional: 0, key: pageRecordKey(this.source, url) };
    page.max = Math.max(page.max, n);
    page.total += n;
    this.pages.set(url, page);
  }

  accept(rowId: unknown, record: CollectedRecord): void {
    const page = this.pages.get(record.url);
    if (rowId !== ++this.ordinal || !page || page.seen >= page.total) throw storageFailure();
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

    if (id !== null || (!mixed && page.total === page.max)) {
      if (record.record_key !== page.key(id, page.seen)) throw storageFailure();
    } else {
      // Feed/plugin IDs may be absent on individual rows. Redirects can put
      // several pages at the same URL, and deduplication leaves index gaps.
      // Keep possible positions for just the current URL, never all records.
      if (this.positions?.page !== page) {
        const keys = new Set<string>();
        for (let i = 0; i < page.max; i++) keys.add(page.key(null, i));
        this.positions = { page, keys };
      }
      if (!this.positions.keys.has(record.record_key)) throw storageFailure();
    }
    page.seen++;
    if (id === null) page.positional++;
    else this.identified++;
  }

  // Stable IDs can repeat across responses. Positional keys can only repeat
  // at the same final URL. Count the rows available at this point in P2.
  availableAt(url: string): number {
    return this.identified + (this.pages.get(url)?.positional ?? 0);
  }

  finish(highWaterMark: unknown): void {
    // Each insert is fresh, in a page transaction. The collector never
    // deletes individual rows. The sequence also detects a lost final suffix.
    if (this.ordinal !== this.count || (highWaterMark ?? 0) !== this.count) throw storageFailure();
    const rule = this.source.extraction;
    if ((rule.adapter === 'html' || rule.adapter === 'json') && !rule.id_field)
      for (const page of this.pages.values()) if (page.seen < page.max) throw storageFailure();
  }
}
