import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RunStore, noSymlink, syncDirectory } from './run-store.js';
import { CollectorError, checkAbort } from '../contracts/errors.js';
import { exportSchema, type ExportReport, type CollectedRecord } from '../contracts/schemas.js';
import { exportFile } from './temporary-file.js';
import { StorageOwner } from './storage-owner.js';

export interface ExportOptions {
  data_dir: string; format: 'jsonl' | 'json' | 'csv'; signal?: AbortSignal; max_bytes?: number;
}
const exportOptions = z.strictObject({
  data_dir: z.string().min(1),
  format: exportSchema.shape.format,
  max_bytes: z.number().int().min(1).max(1099511627776).default(536870912),
  signal: z.instanceof(AbortSignal).optional(),
});
const columns = ['schema_version', 'run_id', 'record_key', 'source_id', 'source_record_id', 'url', 'collected_at', 'published_at', 'content_hash', 'record_json'] as const;
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  if (/^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
export async function exportRun(runId: string, options: ExportOptions): Promise<ExportReport> {
  const parsed = exportOptions.safeParse(options);
  if (!parsed.success) throw new CollectorError('CONFIG_INVALID', 'export', 'Invalid export options. Use data_dir, format, max_bytes and signal.');
  const { format, data_dir, max_bytes: maxBytes, signal = new AbortController().signal } = parsed.data;
  const owner = new StorageOwner(), id = randomUUID();
  const store = owner.resources.own('export-store', new RunStore(runId), store => store.close(), 40);
  let report: ExportReport;
  try {
    checkAbort(signal); await store.openForExport(data_dir);
    const snapshot = store.exportSnapshot();
    let directory = store.dataDirectory;
    for (const segment of ['exports', runId]) { const parent = directory; directory = join(directory, segment); await mkdir(directory, { recursive: true, mode: 0o700 }); await noSymlink(directory); await syncDirectory(parent); }
    const { file, publish } = await exportFile(owner, join(directory, id + '.tmp'), join(directory, id + '.' + format));
    const digest = createHash('sha256'); let bytes = 0, records = 0;
    const write = async (text: string) => {
      checkAbort(signal); const buffer = Buffer.from(text);
      if (bytes + buffer.length > maxBytes) throw new CollectorError('BUDGET_EXCEEDED', 'export', 'Export exceeds max_bytes; no completed export was published.');
      // Bind the expected bytes before handing the buffer to asynchronous I/O.
      bytes += buffer.length;
      digest.update(buffer);
      await file.writeFile(buffer);
    };
    if (format === 'json') await write('[');
    if (format === 'csv') await write(columns.map(csvCell).join(',') + '\r\n');
    for (const record of store.committedRecords()) {
      const json = JSON.stringify(record);
      if (format === 'jsonl') await write(json + '\n');
      else if (format === 'json') await write((records ? ',' : '') + '\n' + json);
      else await write(columns.map(name => csvCell(name === 'record_json' ? json : record[name as keyof CollectedRecord])).join(',') + '\r\n');
      records++;
    }
    if (format === 'json') await write((records ? '\n' : '') + ']\n');
    if (records !== snapshot.counts.records) throw new CollectorError('STORAGE_ERROR', 'export', 'Committed record count does not match the snapshot.');
    const sha256 = digest.digest('hex');
    store.checkWriter();
    const confirm = await publish(signal, bytes, sha256, () => store.checkWriter());
    store.checkWriter();
    report = exportSchema.parse({ schema_version: '4', run_id: runId, export_id: id, format,
      path: `exports/${runId}/${id}.${format}`, sha256, bytes, records, snapshot_seq: snapshot.seq,
      run_state: snapshot.lifecycle_state, run_status: snapshot.status, coverage: snapshot.coverage,
      csv_formula_escaped: format === 'csv', created_at: new Date().toISOString() });
    confirm();
  } catch (error) {
    return owner.fail(error instanceof CollectorError ? error :
      new CollectorError('STORAGE_ERROR', 'export', 'Cannot read the committed snapshot or publish the export.'));
  }
  await owner.close();
  return report;
}
