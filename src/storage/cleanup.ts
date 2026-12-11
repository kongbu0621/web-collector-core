import { opendir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeDirectory, readRun } from './run-store.js';
import { CollectorError, checkAbort } from '../contracts/errors.js';
import { cleanupSchema, type CleanupReport, type CleanupEntry } from '../contracts/schemas.js';

export interface CleanupOptions { data_dir: string; retain_days?: number; max_entries?: number; signal?: AbortSignal }
class PreviewIssue extends Error { constructor(readonly reason: CleanupEntry['reason']) { super(reason); } }
const runId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
// Read only: never create a writer file or acquire a write transaction for a preview.
async function checkWriter(path: string): Promise<void> {
  let db: DatabaseSync | undefined;
  try {
    const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink()) throw new Error();
    db = new DatabaseSync(path, { readOnly: true }); db.exec('PRAGMA busy_timeout=0');
    db.prepare('PRAGMA schema_version').get();
  } catch (error) {
    if ((error as {errcode?: number}).errcode === 5 || /database is locked/.test(String(error))) throw new PreviewIssue('busy');
    throw new PreviewIssue('invalid_journal');
  } finally { db?.close(); }
}
export async function planCleanup(options: CleanupOptions): Promise<CleanupReport> {
  const days = options.retain_days ?? 7, limit = options.max_entries ?? 10000;
  if (!Number.isSafeInteger(days) || days < 0 || days > 36500 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100000)
    throw new CollectorError('CONFIG_INVALID', 'cleanup', 'retain_days must be 0..36500 and max_entries must be 1..100000.');
  const signal = options.signal ?? new AbortController().signal; checkAbort(signal);
  let root: string;
  try { root = await safeDirectory(options.data_dir, false); }
  catch (error) { if (error instanceof CollectorError) throw error; throw new CollectorError('STORAGE_ERROR', 'cleanup', 'Cannot read the data directory.'); }
  const now = Date.now(), entries: CleanupEntry[] = []; let scanned = 0, complete = true;
  const consume = () => { checkAbort(signal); if (scanned >= limit) { complete = false; throw new PreviewIssue('scan_limit'); } scanned++; };
  const list = async (path: string): Promise<Map<string, boolean>> => {
    const result = new Map<string, boolean>();
    const directory = await opendir(path);
    for await (const entry of directory) { consume(); result.set(entry.name, entry.isDirectory() && !entry.isSymbolicLink()); }
    return result;
  };
  const protectedEntry = (paths: string[], reason: CleanupEntry['reason'], id: string | null = null): CleanupEntry => ({ run_id: id, paths,
    decision: 'protected', reason, bytes: null, files: null, eligible_after: null, lifecycle_state: null, snapshot_seq: null });
  const walk = async (path: string, depth = 0): Promise<{bytes: number; files: number; modified: number}> => {
    checkAbort(signal); if (depth > 64) throw new PreviewIssue('unsafe_entry');
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new PreviewIssue('unsafe_entry');
    if (info.isFile()) {
      if (info.nlink !== 1) throw new PreviewIssue('unsafe_entry');
      return { bytes: info.size, files: 1, modified: info.mtimeMs };
    }
    if (!info.isDirectory()) throw new PreviewIssue('unsafe_entry');
    let bytes = 0, files = 0, modified = info.mtimeMs;
    const directory = await opendir(path);
    for await (const entry of directory) {
      consume(); const child = await walk(join(path, entry.name), depth + 1);
      bytes += child.bytes; files += child.files; modified = Math.max(modified, child.modified);
      if (!Number.isSafeInteger(bytes)) throw new PreviewIssue('unsafe_entry');
    }
    return {bytes, files, modified};
  };
  try {
    const top = await list(root);
    for (const [name] of top) if (!['runs','exports'].includes(name)) entries.push(protectedEntry([name], 'out_of_scope'));
    let runs = new Map<string, boolean>(), exports = new Map<string, boolean>();
    let unsafeExports = false;
    for (const name of ['runs', 'exports']) {
      if (!top.has(name)) continue;
      if (!top.get(name)) {
        entries.push(protectedEntry([name], 'unsafe_entry')); if (name === 'exports') unsafeExports = true; continue;
      }
      try { const values = await list(join(root, name)); if (name === 'runs') runs = values; else exports = values; }
      catch (error) { if (error instanceof CollectorError || error instanceof PreviewIssue) throw error; complete = false; entries.push(protectedEntry([name], 'unreadable')); if (name === 'exports') unsafeExports = true; }
    }
    for (const [id, directory] of runs) {
      checkAbort(signal); const paths = ['runs/' + id];
      if (exports.has(id)) paths.push('exports/' + id);
      if (!directory || !runId.test(id)) { entries.push(protectedEntry(paths, 'unknown_entry')); continue; }
      const entry = protectedEntry(paths, 'invalid_journal', id); entries.push(entry);
      try {
        await checkWriter(join(root, paths[0]!, 'writer.sqlite'));
        const state = await readRun(id, {data_dir: root}); entry.lifecycle_state = state.lifecycle_state; entry.snapshot_seq = state.seq;
        if (state.resumable || ['running', 'paused'].includes(state.lifecycle_state)) { entry.reason = 'active_or_resumable'; continue; }
        if (!state.finished_at || !['completed','failed','cancelled'].includes(state.lifecycle_state)) continue;
        if (unsafeExports || exports.has(id) && !exports.get(id)) throw new PreviewIssue('unsafe_entry');
        let modified = Date.parse(state.finished_at), bytes = 0, files = 0;
        for (const path of paths) { const size = await walk(join(root, path)); modified = Math.max(modified, size.modified); bytes += size.bytes; files += size.files; }
        await checkWriter(join(root, paths[0]!, 'writer.sqlite'));
        const after = await readRun(id, {data_dir: root});
        if (after.seq !== state.seq || after.lifecycle_state !== state.lifecycle_state || after.finished_at !== state.finished_at) throw new PreviewIssue('busy');
        const eligible = modified + days * 86400000;
        entry.bytes = bytes; entry.files = files; entry.eligible_after = new Date(eligible).toISOString();
        entry.reason = eligible <= now ? 'expired' : 'not_expired'; entry.decision = eligible <= now ? 'candidate' : 'protected';
      } catch (error) {
        if (error instanceof CollectorError && error.code === 'CANCELLED') throw error;
        entry.reason = error instanceof PreviewIssue ? error.reason : error instanceof CollectorError ? 'invalid_journal' : 'unreadable';
        if (entry.reason === 'scan_limit') { complete = false; break; }
      }
    }
    for (const [id] of exports) if (!runs.has(id) || !runId.test(id)) entries.push(protectedEntry(['exports/' + id], 'unknown_entry'));
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    complete = false; entries.push(protectedEntry([], error instanceof PreviewIssue ? error.reason : 'unreadable'));
  }
  return cleanupSchema.parse({ schema_version: '4', operation: 'cleanup_preview', dry_run: true, execution_supported: false, advisory: true,
    generated_at: new Date(now).toISOString(), retain_days: days, max_entries: limit, scanned_entries: scanned, scan_complete: complete,
    totals: { candidates: entries.filter(e => e.decision === 'candidate').length, protected: entries.filter(e => e.decision === 'protected').length,
      estimated_reclaimable_bytes: entries.reduce((n,e) => n + (e.decision === 'candidate' ? e.bytes ?? 0 : 0), 0) }, entries });
}
