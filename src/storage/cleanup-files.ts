import { parseUniqueJson } from '../adapters/plain-json.js';
import {lstat,opendir} from 'node:fs/promises';
import { lstatSync, type BigIntStats, type Dirent } from 'node:fs';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { storageFailure } from './storage-owner.js';
import {basename,dirname,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {InvalidLocalFile, readBoundedFile} from './bounded-file.js';
import {unchanged,writeAtomicFile,type FileRevision} from './file-resources.js';
import {checkAbort, CollectorError} from '../contracts/errors.js';
import {runIdSchema, sourceSchema, type CleanupEntry, type SourceConfig} from '../contracts/schemas.js';

export class CleanupIssue extends Error{constructor(readonly reason:CleanupEntry['reason']){super(reason);}}
// Only UUIDv4 names emitted by randomUUID() are owned temporary or output files.
const generatedId = /[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/.source;
const epochName = new RegExp('^' + generatedId + '$');
const exportName = new RegExp(String.raw`^${generatedId}\.(?:json|jsonl|csv|tmp)$`);
const runFile = new RegExp(String.raw`^(?:(?:run|writer)\.sqlite(?:-journal|-wal|-shm)?|(?:config\.json|state\.json|records\.jsonl|events\.jsonl)(?:\.${generatedId}\.tmp)?)$`);
export const artifactName = new RegExp(String.raw`^(\d{13})-${generatedId}\.(raw|png)(?:\.tmp)?$`);
const relativePath=z.string().max(4096).refine(p=>p===''||p.split('/').every(s=>s!==''&&s!=='.'&&s!=='..'&&!s.includes('\\')&&!s.includes('\0')));
// Older receipts did not retain ctime. Only files carry this check because
// staging directories are renamed and change again as their contents go away.
export const itemSchema=z.strictObject({
  area:z.enum(['run','exports']), path:relativePath, kind:z.enum(['file','directory']),
  dev:z.string().regex(/^\d+$/), ino:z.string().regex(/^\d+$/), size:z.number().int().nonnegative(),
  mtime:z.string().regex(/^\d+$/), ctime:z.string().regex(/^\d+$/).optional()
});
export type CleanupItem=z.infer<typeof itemSchema>;
export const receiptSchema=z.strictObject({schema_version:z.literal('1'),run_id:runIdSchema,operation_id:z.string().uuid(),state:z.enum(['staging','deleting','completed']),created_at:z.string().datetime(),finished_at:z.string().datetime().nullable(),source_id:sourceSchema.shape.source_id,snapshot_seq:z.number().int().nonnegative(),bytes:z.number().int().nonnegative(),files:z.number().int().nonnegative(),items:z.array(itemSchema).max(100000)});
export type CleanupReceipt=z.infer<typeof receiptSchema>;
const receiptByteLimit=33554432;
export async function info(path:string){try{return await lstat(path,{bigint:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}
export async function directory(path:string){const s=await info(path);if(!s?.isDirectory()||s.isSymbolicLink())throw new CleanupIssue('unsafe_entry');return s;}
// Only the default queue and key-value store are opened by this collector.
// A receipt still needs to meet these path rules if the journal is gone.
function schedulerEntry(item: CleanupItem, runId: string, queueFiles?: ReadonlySet<string>): boolean {
  const parts = item.path.split('/');
  const [, epoch, store, bucket, name] = parts;
  if (!epoch || !epochName.test(epoch) || parts.length > 5) return false;
  if (parts.length >= 3 && store !== 'request_queues' && store !== 'key_value_stores') return false;
  // Earlier BasicCrawler-managed queues used a run-specific alias. Keep
  // accepting that run's own directory alongside the explicit default queue.
  if (parts.length >= 4 && bucket !== 'default' &&
      !(store === 'request_queues' && bucket === `__default_${runId}__`)) return false;
  if (parts.length < 5) return item.kind === 'directory';
  if (item.kind !== 'file' || !name) return false;
  if (name === '__metadata__.json') return true;
  if (store === 'request_queues') return queueFiles?.has(name) ?? /^[a-f0-9]{15}\.json$/.test(name);
  const key = name.replace(/\.__metadata__\.json$/, '');
  return key === 'CRAWLEE_CRAWLER_STATISTICS_' + runId || key === 'CRAWLEE_SESSION_POOL_STATE_' + runId;
}

// A partial cleanup may have already removed the journal. A receipt can
// replay the frozen inventory, but cannot grant ownership of arbitrary files.
function checkEntry(item: CleanupItem, evidence: SourceConfig['evidence'] | 'receipt', runId: string, queueFiles?: ReadonlySet<string>) {
  const {area, path, kind, size} = item;
  const directory = kind === 'directory';
  if (directory && size !== 0) throw new CleanupIssue('unsafe_entry');
  if (!path) {
    if (!directory) throw new CleanupIssue('unsafe_entry');
    return;
  }
  if (area === 'exports') {
    if (directory || !exportName.test(path)) throw new CleanupIssue('unknown_entry');
  } else if (path === 'crawlee' || (path === 'artifacts' && evidence)) {
    if (!directory) throw new CleanupIssue('unsafe_entry');
  } else if (path.startsWith('artifacts/') && evidence) {
    const match = artifactName.exec(path.slice('artifacts/'.length));
    if (directory || !match) throw new CleanupIssue('unknown_entry');
    if (evidence !== 'receipt') {
      if (!(match[2] === 'raw' ? evidence.raw : evidence.screenshot)) throw new CleanupIssue('unknown_entry');
      if (size > evidence.max_bytes) throw new CleanupIssue('unsafe_entry');
    }
  } else if (path.startsWith('crawlee/')) {
    if (!schedulerEntry(item, runId, queueFiles)) throw new CleanupIssue('unknown_entry');
  } else if (directory || !runFile.test(path)) {
    throw new CleanupIssue('unknown_entry');
  }
}
function assertReceipt(current: BigIntStats | null | undefined, revision: FileRevision): void {
  if (!current || current.nlink !== 1n || !unchanged(revision.current, current))
    throw new CleanupIssue('invalid_cleanup_record');
}
export async function checkReceipt(path: string, revision: FileRevision): Promise<void> {
  assertReceipt(await info(path), revision);
}

// Use at the point of mutation, after the last asynchronous lookup.
export function requireCurrentReceipt(path: string, revision: FileRevision): void {
  assertReceipt(lstatSync(path, { bigint: true, throwIfNoEntry: false }), revision);
}

// A published receipt must be readable by the next recovery attempt.
function validateInventory(value: CleanupReceipt): void {
  const invalid = () => new CleanupIssue('invalid_cleanup_record');
  if (value.state === 'completed') {
    if (value.items.length || !value.finished_at) throw invalid();
    return;
  }
  if (value.finished_at !== null) throw invalid();
  const entries = new Map<string, CleanupItem['kind']>();
  let bytes = 0, files = 0;
  for (const item of value.items) {
    const key = item.area + '/' + item.path;
    if (entries.has(key)) throw invalid();
    checkEntry(item, 'receipt', value.run_id);
    entries.set(key, item.kind);
    if (item.kind === 'file') { bytes += item.size; files++; }
  }
  if (entries.get('run/') !== 'directory' || bytes !== value.bytes || files !== value.files) throw invalid();
  // A journal is inventoried under its writer lock. The frozen inventory
  // retains both names even after a partial deletion.
  if (entries.has('run/run.sqlite') && !entries.has('run/writer.sqlite')) throw invalid();
  for (const { area, path } of value.items) {
    if (!path) continue;
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (entries.get(area + '/' + parent) !== 'directory') throw invalid();
  }
}

export async function requireAbsentArea(root: string, id: string, area: CleanupItem['area']): Promise<void> {
  if (await info(join(root, 'cleanup', id, area)) || await info(join(root, area === 'run' ? 'runs' : 'exports', id)))
    throw new CleanupIssue('unsafe_entry');
}

// A prior asynchronous lookup cannot guarantee the name is still free.
// Even an empty directory would be displaced by a POSIX rename.
export function requireVacant(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new CleanupIssue('unsafe_entry');
}

function requireCompleted(root: string, id: string): void {
  requireVacant(join(root, 'runs', id));
  requireVacant(join(root, 'exports', id));
  requireVacant(join(root, 'cleanup', id, 'run'));
  requireVacant(join(root, 'cleanup', id, 'exports'));
}

async function checkCompleted(root: string, id: string): Promise<void> {
  await requireAbsentArea(root, id, 'run');
  await requireAbsentArea(root, id, 'exports');
}

function parseReceipt(bytes: Buffer): CleanupReceipt {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = receiptSchema.parse(parseUniqueJson(text));
    validateInventory(value);
    return value;
  } catch {
    throw new CleanupIssue('invalid_cleanup_record');
  }
}

export async function readReceipt(root: string, id: string, revision?: FileRevision): Promise<CleanupReceipt> {
  const folder = join(root, 'cleanup', id), path = join(folder, 'receipt.json');
  try {
    await directory(join(root, 'cleanup'));
    await directory(folder);
    const s = await info(path);
    if (!s?.isFile() || s.nlink !== 1n || s.size > BigInt(receiptByteLimit))
      throw new CleanupIssue('invalid_cleanup_record');
    if (revision?.current) assertReceipt(s, revision);
    const value = parseReceipt(await readBoundedFile(path, receiptByteLimit));
    if (value.run_id !== id) throw new CleanupIssue('invalid_cleanup_record');
    if (value.state === 'completed') await checkCompleted(root, id);
    const observed = { current: s };
    await checkReceipt(path, observed);
    // Pending receipts bind the scan to a second read during execution.
    // A completed receipt has no second read before its result is reported.
    if (value.state === 'completed') {
      requireCurrentReceipt(path, observed);
      requireCompleted(root, id);
    }
    if (revision) revision.current = s;
    return value;
  } catch (error) {
    // Preserve close failures. A missing, changed or malformed receipt
    // protects its own run, but failed I/O leaves the scan incomplete.
    if (error instanceof CollectorError) throw error;
    if (error instanceof CleanupIssue || error instanceof InvalidLocalFile ||
        (error as NodeJS.ErrnoException | null)?.code === 'ENOENT')
      throw new CleanupIssue('invalid_cleanup_record');
    throw new CleanupIssue('unreadable');
  }
}
export async function writeReceipt(root:string,receipt:CleanupReceipt,preparingDirectory?:string,revision?:FileRevision,
  beforeRename?: () => undefined):Promise<void>{
  // Use the same snapshot for the destination, contents and completion checks.
  const value = receiptSchema.parse(receipt);
  const content = JSON.stringify(value) + '\n';
  // Never publish a receipt that recovery cannot read, before any run is moved.
  if(Buffer.byteLength(content)>receiptByteLimit)throw new Error('Cleanup receipt exceeds its byte limit');
  validateInventory(value);
  const dir = preparingDirectory ?? join(root, 'cleanup', value.run_id);
  await directory(dir);
  const temp = join(dir, 'receipt-' + randomUUID() + '.tmp'), path = join(dir, 'receipt.json');
  const check = value.state === 'completed' ? () => checkCompleted(root, value.run_id) : undefined;
  const confirm = (): undefined => {
    // Replacing a published inventory requires the same receipt, even if
    // it changed during the last asynchronous check of the temporary file.
    if (beforeRename && revision) requireCurrentReceipt(path, revision);
    beforeRename?.();
    if (check) requireCompleted(root, value.run_id);
  };
  await writeAtomicFile(temp, path, file => file.writeFile(content), revision, check, confirm);
  // Once renamed, keep the published receipt even on failure. Never count
  // a deletion if a conflicting path appeared during publication or sync.
  if (check) {
    await check();
    if (revision) {
      await checkReceipt(path, revision);
      requireCurrentReceipt(path, revision);
    }
    requireCompleted(root, value.run_id);
  }
}
// Manual read avoids double closing the Dir owned by an async iterator.
export async function visitDirectory(path: string, visit: (entry: Dirent) => void | Promise<void>): Promise<void> {
  const scope = new ResourceScope();
  let primary: unknown;
  try {
    const dir = await scope.acquire('cleanup-directory', () => opendir(path), async dir => {
      try { await dir.close(); } catch { throw storageFailure(); }
    });
    for (let entry; (entry = await dir.read()) !== null;) await visit(entry);
  } catch (error) { primary = error; throw error; }
  finally {
    const failures = await scope.close();
    if (failures.length) throw decideCleanup(primary, failures)!;
  }
}
export async function inventory(path:string,area:'run'|'exports',consume:()=>void,signal:AbortSignal,evidence?:SourceConfig['evidence'],requestIds?:readonly string[]):Promise<CleanupItem[]>{
  const runId = basename(path) === 'run' ? basename(dirname(path)) : basename(path);
  // The pinned filesystem backend names queue files with the first 15 hex
  // digits of SHA-256(uniqueKey). The collector uses the SQLite job ID as key.
  const queueFiles = requestIds && new Set(requestIds.map(key =>
    createHash('sha256').update(key).digest('hex').slice(0, 15) + '.json'));
  const items:CleanupItem[]=[];
  async function walk(current:string,relative:string,depth:number){
    checkAbort(signal);if(depth>64)throw new CleanupIssue('unsafe_entry');const s=await info(current);
    if(!s||s.isSymbolicLink()||!s.isDirectory()&&!s.isFile()||s.isFile()&&s.nlink!==1n||s.size>BigInt(Number.MAX_SAFE_INTEGER))throw new CleanupIssue('unsafe_entry');
    if(!relativePath.safeParse(relative).success)throw new CleanupIssue('unsafe_entry');
    const item: CleanupItem = {area,path:relative,kind:s.isDirectory()?'directory':'file',dev:String(s.dev),ino:String(s.ino),size:s.isFile()?Number(s.size):0,mtime:String(s.mtimeNs)};
    if (s.isFile()) item.ctime = String(s.ctimeNs);
    checkEntry(item,evidence,runId,queueFiles);
    items.push(item);
    if(s.isDirectory())await visitDirectory(current,async entry=>{consume();await walk(join(current,entry.name),relative?relative+'/'+entry.name:entry.name,depth+1);});
  }
  await walk(path,'',0);return items;
}
function matchesItem(s: BigIntStats | null | undefined, item: CleanupItem): boolean {
  return !!s&&!s.isSymbolicLink()&&String(s.dev)===item.dev&&String(s.ino)===item.ino&&
    (item.kind==='directory'?s.isDirectory():s.isFile()&&s.nlink===1n&&Number(s.size)===item.size&&String(s.mtimeNs)===item.mtime&&
      (item.ctime===undefined||String(s.ctimeNs)===item.ctime));
}
export async function matches(path: string, item: CleanupItem): Promise<boolean> {
  return matchesItem(await info(path), item);
}

// Only the last check before a filesystem change needs to be synchronous.
// Keep the same identity and revision rules as the asynchronous inventory.
export function requireCurrentItem(path: string, item: CleanupItem | undefined): void {
  if (!item || !matchesItem(lstatSync(path, { bigint: true, throwIfNoEntry: false }), item))
    throw new CleanupIssue('unsafe_entry');
}
