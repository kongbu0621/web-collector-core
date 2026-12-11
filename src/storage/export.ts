import { mkdir, open, link, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { RunStore, safeDirectory, noSymlink, syncDirectory } from './run-store.js';
import { CollectorError, checkAbort } from '../contracts/errors.js';
import { exportSchema, type ExportReport, type CollectedRecord } from '../contracts/schemas.js';
import { discardTemporaryFile } from './temporary-file.js';
import { finalize } from '../core/finalize.js';

export interface ExportOptions {
  data_dir: string; format: 'jsonl' | 'json' | 'csv'; signal?: AbortSignal; max_bytes?: number;
}
const columns = ['schema_version', 'run_id', 'record_key', 'source_id', 'source_record_id', 'url', 'collected_at', 'published_at', 'content_hash', 'record_json'] as const;
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  if (/^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
export async function exportRun(runId: string, options: ExportOptions): Promise<ExportReport> {
  if (!['jsonl', 'json', 'csv'].includes(options.format)) throw new CollectorError('CONFIG_INVALID', 'export', 'Export format must be jsonl, json or csv.');
  const maxBytes = options.max_bytes ?? 536870912;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1099511627776)
    throw new CollectorError('CONFIG_INVALID', 'export', 'Export byte limit must be a positive integer no larger than 1 TiB.');
  const signal = options.signal ?? new AbortController().signal;
  const store = new RunStore(runId), id = randomUUID();
  let file: FileHandle | undefined, temporary: string | undefined, destination: string | undefined, published = false, owned = false;
  try {
    checkAbort(signal); await store.openForExport(options.data_dir);
    const snapshot = store.inspect();
    const root = await safeDirectory(options.data_dir, false);
    let directory = root;
    for (const segment of ['exports', runId]) { const parent = directory; directory = join(directory, segment); await mkdir(directory, { recursive: true, mode: 0o700 }); await noSymlink(directory); await syncDirectory(parent); }
    temporary = join(directory, id + '.tmp'); destination = join(directory, id + '.' + options.format);
    file = await open(temporary, 'wx', 0o600); owned = true;
    const digest = createHash('sha256'); let bytes = 0, records = 0;
    const write = async (text: string) => {
      checkAbort(signal); const buffer = Buffer.from(text);
      if (bytes + buffer.length > maxBytes) throw new CollectorError('BUDGET_EXCEEDED', 'export', 'Export exceeds max_bytes; no completed export was published.');
      await file!.writeFile(buffer); bytes += buffer.length; digest.update(buffer);
    };
    if (options.format === 'json') await write('[');
    if (options.format === 'csv') await write(columns.map(csvCell).join(',') + '\r\n');
    for (const record of store.committedRecords()) {
      const json = JSON.stringify(record);
      if (options.format === 'jsonl') await write(json + '\n');
      else if (options.format === 'json') await write((records ? ',' : '') + '\n' + json);
      else await write(columns.map(name => csvCell(name === 'record_json' ? json : record[name as keyof CollectedRecord])).join(',') + '\r\n');
      records++;
    }
    if (options.format === 'json') await write((records ? '\n' : '') + ']\n');
    if (records !== snapshot.counts.records) throw new CollectorError('STORAGE_ERROR', 'export', 'Committed record count does not match the snapshot.');
    checkAbort(signal); await file.sync(); await file.close(); file = undefined;
    // An exclusive hard link publishes the complete file without replacing a target.
    // Cancellation is accepted until this publication starts, including during fsync.
    checkAbort(signal);
    await link(temporary, destination); published = true; await syncDirectory(directory);
    await unlink(temporary); owned = false; temporary = undefined; await syncDirectory(directory);
    return exportSchema.parse({ schema_version: '4', run_id: runId, export_id: id, format: options.format,
      path: `exports/${runId}/${id}.${options.format}`, sha256: digest.digest('hex'), bytes, records, snapshot_seq: snapshot.seq,
      run_state: snapshot.lifecycle_state, run_status: snapshot.status, coverage: snapshot.coverage,
      csv_formula_escaped: options.format === 'csv', created_at: new Date().toISOString() });
  } catch (error) {
    if (published && destination) await unlink(destination).catch(() => {});
    if (error instanceof CollectorError) throw error;
    throw new CollectorError('STORAGE_ERROR', 'export', 'Cannot read the committed snapshot or publish the export.');
  } finally {
    await finalize([() => discardTemporaryFile(file, temporary, owned), () => store.close()]);
  }
}
