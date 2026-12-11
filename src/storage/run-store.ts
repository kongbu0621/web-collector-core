import { mkdir, open, realpath, lstat, rename } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { LocalLock } from './local-lock.js';
import {maintenanceLock,assertRunAvailable} from './maintenance.js';
import { emptyDiscovery, type DiscoveryBatch } from '../adapters/discover.js';
import { hash } from '../contracts/hash.js';
import { randomUUID } from 'node:crypto';
import { CollectorError } from '../contracts/errors.js';
import { summarySchema, recordSchema, eventSchema, sourceSchema, type BackendName, type CollectedRecord, type CollectEvent, type RunSummary } from '../contracts/schemas.js';
import { discardTemporaryFile } from './temporary-file.js';
import { finalize } from '../core/finalize.js';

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
  let owned = false;
  try {
    const root = await safeDirectory(data_dir, true);
    path = join(root, '.write-probe-' + randomUUID());
    file = await open(path, 'wx', 0o600); owned = true; await file.writeFile('probe'); await file.sync();
  } catch (error) { if (error instanceof CollectorError) throw error; throw storageError(); }
  finally { await discardTemporaryFile(file, path, owned); }
}
export interface Job {
  id: string; url: string; position: number; depth: number; pagination_chain: string[]; status: string; attempts: number; backend: BackendName | null;
  last_attempt: Extract<CollectEvent, { type: 'attempt_result' }> | null; result: import('../contracts/schemas.js').PageResult | null;
}
export interface FrozenRun { source: import('../contracts/schemas.js').SourceConfig; request: import('../contracts/schemas.js').CollectRequest; config_hash: string; binding: string; source_adapter: import('../adapters/plugin-contract.js').AdapterBinding | null }
export class RunStore {
  readonly run_id: string;
  readonly epoch = randomUUID();
  private directory = '';
  private records?: FileHandle;
  private events?: FileHandle;
  private db?: DatabaseSync;
  private readonly lock = new LocalLock();
  constructor(runId: string = randomUUID()) { validateRunId(runId); this.run_id = runId; }
  get output() { return { records: `runs/${this.run_id}/records.jsonl`, events: `runs/${this.run_id}/events.jsonl` }; }
  get crawlerDirectory(): string { return join(this.directory, 'crawlee', this.epoch); }
  get seq(): number { return Number(this.db!.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM events').get()!.n); }
  get elapsed(): number { return this.meta<number>('elapsed_ms') ?? 0; }
  get paused(): number { return this.meta<number>('paused_ms') ?? 0; }
  get notBefore(): number { return this.meta<number>('not_before') ?? 0; }
  private meta<T>(key: string): T | undefined {
    const row = this.db!.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) as T : undefined;
  }
  private put(key: string, value: unknown): void { this.db!.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }
  private transaction(work: () => void): void {
    try { this.db!.exec('BEGIN IMMEDIATE'); work(); this.db!.exec('COMMIT'); }
    catch { try { this.db!.exec('ROLLBACK'); } catch {} throw storageError(); }
  }
  async initialize(data_dir: string, config: FrozenRun): Promise<void> {
    let admission:LocalLock|undefined;
    try {
      const root = await safeDirectory(data_dir, true);
      admission=await maintenanceLock(root);await assertRunAvailable(root,this.run_id);
      const runs = join(root, 'runs'); await mkdir(runs, { recursive: true, mode: 0o700 }); await noSymlink(runs);
      this.directory = join(runs, this.run_id); await mkdir(this.directory, { mode: 0o700 });
      await this.lock.acquire(join(this.directory, 'writer.sqlite'));
      const file = await open(join(this.directory, 'run.sqlite'), 'wx', 0o600); await file.close();
      this.db = new DatabaseSync(join(this.directory, 'run.sqlite'));
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
        CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE jobs(id TEXT PRIMARY KEY, url TEXT NOT NULL, position INTEGER NOT NULL, depth INTEGER NOT NULL DEFAULT 0, pagination_chain TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, backend TEXT, last_attempt TEXT, result TEXT, reported INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT, record_key TEXT NOT NULL, content_hash TEXT NOT NULL, json TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, UNIQUE(record_key,content_hash));
        CREATE TABLE events(seq INTEGER PRIMARY KEY, json TEXT NOT NULL);`);
      this.transaction(() => {
        this.put('format', 4); this.put('config', config); this.put('elapsed_ms', 0); this.put('paused_ms', 0); this.put('network_requests', 0); this.put('not_before', 0);
        this.put('lifecycle', { lifecycle_state: 'running', status: null, stop_reason: 'running', coverage: 'unknown', resumable: true, finished_at: null });
        const urls = [...new Set(config.request.seed_urls)];
        for (const [position, url] of urls.entries()) { const id = hash([config.source.source_id, 'GET', url]);
          this.db!.prepare('INSERT INTO jobs(id,url,position,pagination_chain) VALUES (?,?,?,?)').run(id, url, position, JSON.stringify([id])); }
      });
      this.records = await open(join(this.directory, 'records.jsonl'), 'wx', 0o600);
      this.events = await open(join(this.directory, 'events.jsonl'), 'wx', 0o600);
      await this.snapshot('config.json', config); await this.snapshot('state.json', this.inspect()); await syncDirectory(runs);
    } catch (error) { await this.close(); if (error instanceof CollectorError) throw error; throw storageError(); }
    finally{admission?.close();}
  }
  async reopen(data_dir: string): Promise<FrozenRun> {
    let admission:LocalLock|undefined;
    try {
      const root=await safeDirectory(data_dir,false);admission=await maintenanceLock(root);await assertRunAvailable(root,this.run_id);
      this.directory = await runDirectory(data_dir, this.run_id);
      const path = join(this.directory, 'run.sqlite');
      try { await noSymlink(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'This run has no v4 recovery journal.'); throw error;
      }
      await this.lock.acquire(join(this.directory, 'writer.sqlite'));
      // Separate writer locks remain fail-fast. This journal timeout only lets
      // brief read-only inspection snapshots finish before an atomic commit.
      this.db = new DatabaseSync(path); this.db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;');
      if (this.meta('format') !== 4) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'This version requires a v4 journal; use the matching reader for older runs.');
      if (this.db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok') throw storageError();
      const config = this.meta<FrozenRun>('config'); if (!config) throw storageError();
      const state = this.inspect();
      if (!['running', 'paused'].includes(state.lifecycle_state)) throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'A terminal run cannot be resumed. Start a new run explicitly.');
      return config;
    } catch (error) { await this.close(); if (error instanceof CollectorError) throw error; throw storageError(); }
    finally{admission?.close();}
  }
  // The SQLite journal is authoritative. Rebuild derived JSONL files atomically,
  // including records committed just before a crash interrupted file append.
  async repairOutputs(): Promise<void> {
    await this.rebuild('records.jsonl', 'SELECT json FROM records ORDER BY id', value => {
      const record = recordSchema.parse(value); if (record.run_id !== this.run_id || record.content_hash !== hash(record.payload)) throw storageError();
    });
    let seq = 0;
    await this.rebuild('events.jsonl', 'SELECT json FROM events ORDER BY seq', value => {
      const event = eventSchema.parse(value); if (event.run_id !== this.run_id || event.seq !== ++seq) throw storageError();
    });
    this.records = await open(join(this.directory, 'records.jsonl'), 'a', 0o600);
    this.events = await open(join(this.directory, 'events.jsonl'), 'a', 0o600);
  }
  private async rebuild(name: string, query: string, validate: (value: unknown) => void): Promise<void> {
    const temp = join(this.directory, name + '.' + randomUUID() + '.tmp'); let file: FileHandle | undefined, owned = false;
    try {
      file = await open(temp, 'wx', 0o600); owned = true;
      for (const row of this.db!.prepare(query).iterate()) { const text = String(row.json); validate(JSON.parse(text)); await file.writeFile(text + '\n'); }
      await file.sync(); await file.close(); file = undefined; await rename(temp, join(this.directory, name)); owned = false; await syncDirectory(this.directory);
    } catch { throw storageError(); }
    finally { await discardTemporaryFile(file, temp, owned); }
  }
  job(id: string): Job {
    const row = this.db!.prepare('SELECT * FROM jobs WHERE id=?').get(id); if (!row) throw storageError();
    return { id: String(row.id), url: String(row.url), position: Number(row.position), depth: Number(row.depth), pagination_chain: JSON.parse(String(row.pagination_chain)), status: String(row.status), attempts: Number(row.attempts),
      backend: row.backend as BackendName | null, last_attempt: row.last_attempt ? JSON.parse(String(row.last_attempt)) : null, result: row.result ? JSON.parse(String(row.result)) : null };
  }
  pending(maxPages: number): Job[] { return this.db!.prepare("SELECT id FROM jobs WHERE status='pending' AND position<? ORDER BY position").all(maxPages).map(row => this.job(String(row.id))); }
  unacknowledgedRecords(): CollectedRecord[] { return this.db!.prepare('SELECT json FROM records WHERE acknowledged=0 ORDER BY id').all().map(row => recordSchema.parse(JSON.parse(String(row.json)))); }
  hasRecord(record: CollectedRecord): boolean { return !!this.db!.prepare('SELECT 1 FROM records WHERE record_key=? AND content_hash=?').get(record.record_key, record.content_hash); }
  unreportedPages(): import('../contracts/schemas.js').PageResult[] {
    return this.db!.prepare("SELECT result FROM jobs WHERE status!='pending' AND reported=0 ORDER BY position").all().map(row => JSON.parse(String(row.result)));
  }
  async commitPage(result: import('../contracts/schemas.js').PageResult, records: CollectedRecord[], batch?: DiscoveryBatch): Promise<Job[]> {
    const added: string[] = [];
    const fresh = records.filter((record, index) => !this.hasRecord(record) && records.findIndex(r => r.record_key === record.record_key && r.content_hash === record.content_hash) === index);
    this.transaction(() => {
      if (batch) {
        const config = this.meta<FrozenRun>('config')!;
        const parent = this.job(result.request_id);
        Object.assign(result.discovery, batch.stats);
        let position = Number(this.db!.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n);
        for (const target of batch.urls) {
          const id = hash([config.source.source_id, 'GET', target.url]);
          if (target.kind === 'next' && (parent.pagination_chain.includes(id) || batch.final_key === id)) { result.discovery.pagination_loops++; continue; }
          if (this.db!.prepare('SELECT 1 FROM jobs WHERE id=?').get(id)) { result.discovery.duplicates++; continue; }
          const depth = parent.depth + (target.kind === 'link' ? 1 : 0);
          if (depth > config.source.limits.max_depth) { result.discovery.depth_limited++; continue; }
          if (position >= config.source.limits.max_queued_urls) { result.discovery.queue_limited++; continue; }
          const chain = target.kind === 'next' ? [...parent.pagination_chain, batch.final_key, id] : [id];
          this.db!.prepare('INSERT INTO jobs(id,url,position,depth,pagination_chain) VALUES (?,?,?,?,?)').run(id, target.url, position++, depth, JSON.stringify([...new Set(chain)]));
          added.push(id); result.discovery.enqueued++;
        }
      }
      for (const record of fresh) {
        recordSchema.parse(record);
        const text = JSON.stringify(record); if (Buffer.byteLength(text) > 67108864) throw storageError();
        this.db!.prepare('INSERT INTO records(record_key,content_hash,json) VALUES (?,?,?)').run(record.record_key, record.content_hash, text);
      }
      this.db!.prepare('UPDATE jobs SET status=?,result=? WHERE id=?').run(result.page_status === 'success' ? 'success' : 'failed', JSON.stringify(result), result.request_id);
    });
    for (const record of fresh) await this.append(this.records, record);
    return added.map(id => this.job(id));
  }
  async appendEvent(event: CollectEvent): Promise<void> {
    eventSchema.parse(event);
    this.transaction(() => {
      if (event.seq !== this.seq + 1) throw storageError();
      this.db!.prepare('INSERT INTO events VALUES (?,?)').run(event.seq, JSON.stringify(event));
      if (event.type === 'attempt_started') {
        const job = this.job(event.data.request_id);
        if (job.status !== 'pending' || event.data.attempt_count !== job.attempts + 1) throw storageError();
        this.db!.prepare('UPDATE jobs SET attempts=?,backend=?,last_attempt=NULL WHERE id=?').run(event.data.attempt_count, event.data.backend, job.id);
      } else if (event.type === 'attempt_result') {
        this.db!.prepare('UPDATE jobs SET last_attempt=? WHERE id=?').run(JSON.stringify(event), event.data.request_id);
        if (event.data.error?.code === 'RATE_LIMITED') this.put('not_before', event.data.not_before ? Date.parse(event.data.not_before) : 0);
      } else if (event.type === 'page_result') {
        this.db!.prepare('UPDATE jobs SET status=?,result=?,reported=1 WHERE id=?').run(event.data.page_status === 'success' ? 'success' : 'failed', JSON.stringify(event.data), event.data.request_id);
      } else if (event.type === 'record_committed') {
        this.db!.prepare('UPDATE records SET acknowledged=1 WHERE record_key=? AND content_hash=?').run(event.data.record_key, event.data.content_hash);
      } else if (event.type === 'run_finished' || event.type === 'run_paused') {
        this.put('lifecycle', event.data); this.put('paused_at', event.type === 'run_paused' ? (this.meta<number>('paused_at') || Date.parse(event.timestamp)) : 0);
      } else if (event.type === 'run_resumed') {
        const pausedAt = this.meta<number>('paused_at') ?? 0;
        if (pausedAt) this.put('paused_ms', this.paused + Math.max(0, Date.parse(event.timestamp) - pausedAt));
        this.put('paused_at', 0); this.put('not_before', 0);
        this.put('lifecycle', { lifecycle_state: 'running', status: null, stop_reason: 'running', coverage: 'unknown', resumable: true, finished_at: null });
      }
    });
    await this.append(this.events, event);
  }
  setElapsed(value: number): void { this.transaction(() => this.put('elapsed_ms', Math.max(0, Math.ceil(value)))); }
  paceAt(origin: string): number { return this.meta<number>('pace:' + origin) ?? 0; }
  setPace(origin: string, value: number): void { this.transaction(() => this.put('pace:' + origin, value)); }
  networkRequest(): void { this.transaction(() => this.put('network_requests', (this.meta<number>('network_requests') ?? 0) + 1)); }
  inspect(): RunSummary {
    const config = this.meta<FrozenRun>('config'); if (!config) throw storageError();
    const lifecycle = this.meta<Partial<RunSummary>>('lifecycle')!;
    const rows = this.db!.prepare('SELECT id FROM jobs ORDER BY position').all();
    const jobs = rows.map(row => this.job(String(row.id)));
    const errors: Record<string, number> = {};
    const discovery = emptyDiscovery();
    for (const job of jobs) if (job.result) for (const key of Object.keys(discovery) as Array<keyof typeof discovery>) discovery[key] += job.result.discovery[key];
    for (const job of jobs) if (job.result?.error) errors[job.result.error.code] = (errors[job.result.error.code] ?? 0) + 1;
    return summarySchema.parse({ ...lifecycle, schema_version: '4', run_id: this.run_id,
      counts: { requested_pages: config.request.seed_urls.length, unique_pages: jobs.length, succeeded_pages: jobs.filter(j => j.status === 'success').length,
        failed_pages: jobs.filter(j => j.status === 'failed').length, pending_pages: jobs.filter(j => j.status === 'pending').length,
        records: Number(this.db!.prepare('SELECT COUNT(*) AS n FROM records').get()!.n), attempts: jobs.reduce((n,j) => n + j.attempts, 0), network_requests: this.meta('network_requests') ?? 0 },
      discovery, errors: { ...lifecycle.errors, ...errors }, resumable: ['running','paused'].includes(lifecycle.lifecycle_state!), next_cursor: null,
      elapsed_ms: this.elapsed, paused_ms: this.paused, seq: this.seq, not_before: this.notBefore ? new Date(this.notBefore).toISOString() : null,
      output: this.output, finished_at: lifecycle.finished_at ?? null });
  }
  async openForExport(dataDir: string): Promise<void> {
    let admission:LocalLock|undefined;
    try {
      const root=await safeDirectory(dataDir,false);admission=await maintenanceLock(root);await assertRunAvailable(root,this.run_id);
      this.directory = await runDirectory(dataDir, this.run_id);
      await noSymlink(join(this.directory, 'run.sqlite'));
      await this.lock.acquire(join(this.directory, 'writer.sqlite'));
      this.db = new DatabaseSync(join(this.directory, 'run.sqlite'), { readOnly: true });
      this.db.exec('PRAGMA busy_timeout=250; BEGIN;');
      if (this.meta('format') !== 4) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'This version requires a v4 journal; use the matching reader for older runs.');
      if (this.db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok') throw storageError();
    } catch (error) { await this.close(); if (error instanceof CollectorError) throw error; throw storageError(); }
    finally{admission?.close();}
  }
  *committedRecords(): Generator<CollectedRecord> {
    for (const row of this.db!.prepare('SELECT json FROM records ORDER BY id').iterate()) {
      let record: CollectedRecord;
      try { record = recordSchema.parse(JSON.parse(String(row.json))); } catch { throw storageError(); }
      if (record.run_id !== this.run_id || record.content_hash !== hash(record.payload)) throw storageError();
      yield record;
    }
  }
  async snapshot(name: 'config.json' | 'state.json', data: unknown): Promise<void> {
    const path = join(this.directory, name + '.' + randomUUID() + '.tmp'); let file: FileHandle | undefined, owned = false;
    try {
      file = await open(path, 'wx', 0o600); owned = true; await file.writeFile(JSON.stringify(data) + '\n'); await file.sync(); await file.close(); file = undefined;
      await rename(path, join(this.directory, name)); owned = false; await syncDirectory(this.directory);
    } catch { throw storageError(); }
    finally { await discardTemporaryFile(file, path, owned); }
  }
  private async append(file: FileHandle | undefined, data: unknown): Promise<void> {
    try { if (!file) throw storageError(); await file.writeFile(JSON.stringify(data) + '\n'); await file.sync(); }
    catch { throw storageError(); }
  }
  async close(): Promise<void> {
    const files = [this.records, this.events]; this.records = undefined; this.events = undefined;
    const db = this.db; this.db = undefined;
    try { await finalize([...files.map(file => () => file?.close()), () => { db?.close(); }, () => this.lock.close()]); }
    catch { throw storageError(); }
  }
  static async read(runId: string, dataDir: string): Promise<RunSummary> {
    const store = new RunStore(runId);
    try {
      store.directory = await runDirectory(dataDir, runId); const path = join(store.directory, 'run.sqlite'); await noSymlink(path);
      store.db = new DatabaseSync(path, { readOnly: true });
      store.db.exec('PRAGMA busy_timeout=250; BEGIN;');
      if (store.meta('format') !== 4) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'This version requires a v4 journal; use the matching reader for older runs.');
      return store.inspect();
    } catch (error) { if (error instanceof CollectorError) throw error; throw storageError(); }
    finally { await store.close(); }
  }
  static async retentionInfo(runId:string,dataDir:string){
    const store=new RunStore(runId);
    try{
      store.directory=await runDirectory(dataDir,runId);const path=join(store.directory,'run.sqlite');await noSymlink(path);
      store.db=new DatabaseSync(path,{readOnly:true});store.db.exec('PRAGMA busy_timeout=0; BEGIN;');
      if(store.meta('format')!==4)throw storageError();
      const config=store.meta<FrozenRun>('config');const source=sourceSchema.parse(config?.source);
      const row=store.db.prepare('SELECT json FROM events WHERE seq=1').get();const first=eventSchema.parse(JSON.parse(String(row?.json)));
      if(first.type!=='run_started'||first.run_id!==runId||first.data.source_id!==source.source_id)throw storageError();
      return {state:store.inspect(),source_id:source.source_id,retention:source.retention??{retain_days:7},started_at:first.timestamp};
    }catch(error){if(error instanceof CollectorError)throw error;throw storageError();}finally{await store.close();}
  }
}
function validateRunId(runId: string): void {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(runId)) throw new CollectorError('CONFIG_INVALID', 'storage', 'Invalid run_id.');
}
async function runDirectory(dataDir: string, runId: string): Promise<string> {
  validateRunId(runId); const root = await safeDirectory(dataDir, false);
  for (const path of [join(root, 'runs'), join(root, 'runs', runId)]) await noSymlink(path);
  return join(root, 'runs', runId);
}
export async function readRun(run_id: string, options: { data_dir: string }): Promise<RunSummary> { return RunStore.read(run_id, options.data_dir); }
