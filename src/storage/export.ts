import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RunStore } from './run-store.js';
import { explicitFields } from '../contracts/data-fields.js';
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
const explicitExport = explicitFields(...Object.keys(exportOptions.shape));
const columns = ['schema_version', 'run_id', 'record_key', 'source_id', 'source_record_id', 'url', 'collected_at', 'published_at', 'content_hash', 'record_json'] as const;
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  if (/^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
export async function exportRun(runId: string, options: ExportOptions): Promise<ExportReport> {
  let parsed: z.output<typeof exportOptions>;
  try { parsed = exportOptions.parse(explicitExport(options)); }
  catch { throw new CollectorError('CONFIG_INVALID', 'export', 'Invalid export options. Use data_dir, format, max_bytes and signal.'); }
  const { format, data_dir, max_bytes: maxBytes, signal = new AbortController().signal } = parsed;
  const owner = new StorageOwner(), id = randomUUID();
  const store = owner.resources.own('export-store', new RunStore(runId), store => store.close(), 40);
  let report: ExportReport, checkPublished: () => void;
  try {
    checkAbort(signal); await store.openForExport(data_dir);
    const snapshot = store.exportSnapshot();
    const { writer, publish } = await exportFile(owner, store.dataDirectory, runId, id, format);
    let bytes = 0, records = 0;
    const write = async (text: string) => {
      checkAbort(signal); const buffer = Buffer.from(text);
      if (bytes + buffer.length > maxBytes) throw new CollectorError('BUDGET_EXCEEDED', 'export', 'Export exceeds max_bytes; no completed export was published.');
      await writer.writeFile(buffer);
      bytes += buffer.length;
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
    const sha256 = writer.sha256;
    store.checkWriter();
    const confirm = await publish(signal, bytes, sha256, () => store.checkWriter());
    store.checkWriter();
    report = exportSchema.parse({ schema_version: '4', run_id: runId, export_id: id, format,
      path: `exports/${runId}/${id}.${format}`, sha256, bytes, records, snapshot_seq: snapshot.seq,
      run_state: snapshot.lifecycle_state, run_status: snapshot.status, coverage: snapshot.coverage,
      csv_formula_escaped: format === 'csv', created_at: new Date().toISOString() });
    checkPublished = confirm();
  } catch (error) {
    return owner.fail(error instanceof CollectorError ? error :
      new CollectorError('STORAGE_ERROR', 'export', 'Cannot read the committed snapshot or publish the export.'));
  }
  await owner.close();
  // Teardown may have outlived the verified file or its directory. At this
  // point ownership has transferred, so report a change without unlinking.
  checkPublished();
  return report;
}
