import { mkdir, open, realpath, lstat, rename, readFile, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { CollectorError } from '../contracts/errors.js';
import { summarySchema, type CollectedRecord, type CollectEvent, type RunSummary } from '../contracts/schemas.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
function storageError(): CollectorError { return new CollectorError('STORAGE_ERROR', 'storage', 'Local storage operation failed; no successful completion may be assumed.'); }
function inside(parent: string, child: string): boolean { const path = relative(parent, child); return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path)); }
export async function safeDirectory(path: string, create: boolean): Promise<string> {
  if (!isAbsolute(path)) throw new CollectorError('CONFIG_INVALID', 'storage', 'data_dir must be an absolute path outside the installed package.');
  if (inside(packageRoot, resolve(path))) throw new CollectorError('CONFIG_INVALID', 'storage', 'Run data must be outside the installed package directory.');
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const root = await realpath(path);
  if (inside(await realpath(packageRoot), root)) throw new CollectorError('CONFIG_INVALID', 'storage', 'Run data resolves inside the installed package.');
  return root;
}
export async function noSymlink(path: string): Promise<void> { if ((await lstat(path)).isSymbolicLink()) throw storageError(); }
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return; // Windows directory fsync is not provided by Node.
  const dir = await open(path, 'r'); try { await dir.sync(); } finally { await dir.close(); }
}
export async function probeDataDirectory(data_dir: string): Promise<void> {
  let file: FileHandle | undefined;
  let path: string | undefined;
  try {
    const root = await safeDirectory(data_dir, true);
    path = join(root, '.write-probe-' + randomUUID());
    file = await open(path, 'wx', 0o600); await file.writeFile('probe'); await file.sync();
  } catch (error) { if (error instanceof CollectorError) throw error; throw storageError(); }
  finally { if (file) await file.close(); if (path) await unlink(path).catch(() => {}); }
}
export class RunStore {
  readonly run_id = randomUUID();
  private directory = '';
  private records?: FileHandle;
  private events?: FileHandle;
  get output() { return { records: `runs/${this.run_id}/records.jsonl`, events: `runs/${this.run_id}/events.jsonl` }; }
  get crawlerDirectory(): string { return join(this.directory, 'crawlee'); }
  async initialize(data_dir: string, config: unknown): Promise<void> {
    try {
      const root = await safeDirectory(data_dir, true);
      const runs = join(root, 'runs'); await mkdir(runs, { recursive: true, mode: 0o700 }); await noSymlink(runs);
      this.directory = join(runs, this.run_id);
      await mkdir(this.directory, { mode: 0o700 }); // Exclusive run ID; never re-open or truncate another run.
      this.records = await open(join(this.directory, 'records.jsonl'), 'wx', 0o600);
      this.events = await open(join(this.directory, 'events.jsonl'), 'wx', 0o600);
      await this.snapshot('config.json', config);
      await syncDirectory(runs);
    } catch (error) { await this.close(); if (error instanceof CollectorError) throw error; throw storageError(); }
  }
  async snapshot(name: 'config.json' | 'state.json', data: unknown): Promise<void> {
    const path = join(this.directory, name + '.tmp'); let file: FileHandle | undefined;
    try {
      file = await open(path, 'wx', 0o600); await file.writeFile(JSON.stringify(data) + '\n'); await file.sync();
      await file.close(); file = undefined;
      await rename(path, join(this.directory, name)); await syncDirectory(this.directory);
    } catch { if (file) await file.close().catch(() => {}); throw storageError(); }
  }
  async appendRecord(record: CollectedRecord): Promise<void> { await this.append(this.records, record); }
  async appendEvent(event: CollectEvent): Promise<void> { await this.append(this.events, event); }
  private async append(file: FileHandle | undefined, data: unknown): Promise<void> {
    try { if (!file) throw storageError(); await file.writeFile(JSON.stringify(data) + '\n'); await file.sync(); }
    catch { throw storageError(); }
  }
  async close(): Promise<void> {
    const files = [this.records, this.events]; this.records = undefined; this.events = undefined;
    const results = await Promise.allSettled(files.map(file => file?.close()));
    if (results.some(result => result.status === 'rejected')) throw storageError();
  }
}
export async function readRun(run_id: string, options: { data_dir: string }): Promise<RunSummary> {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(run_id)) throw new CollectorError('CONFIG_INVALID', 'storage', 'Invalid run_id.');
  try {
    const root = await safeDirectory(options.data_dir, false);
    for (const path of [join(root, 'runs'), join(root, 'runs', run_id), join(root, 'runs', run_id, 'state.json')]) await noSymlink(path);
    const state: unknown = JSON.parse(await readFile(join(root, 'runs', run_id, 'state.json'), 'utf8'));
    const parsed = summarySchema.safeParse(state);
    if (!parsed.success || parsed.data.run_id !== run_id) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'Run is incomplete or its state is invalid. This milestone cannot resume it; v1 historical summaries require the S1 reader.');
    return parsed.data;
  } catch (error) { if (error instanceof CollectorError) throw error; throw storageError(); }
}
