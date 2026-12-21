import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { explicitFields, explicitItems } from '../contracts/data-fields.js';
import { safeDirectory, RunStore } from './run-store.js';
import { CollectorError, checkAbort } from '../contracts/errors.js';
import { runIdSchema, cleanupSchema, type CleanupReport, type CleanupEntry } from '../contracts/schemas.js';
import {decideCleanup} from '../core/cleanup-decision.js';
import { ResourceScope } from '../core/resource-scope.js';
import {closeDatabase} from './storage-owner.js';
import type { FileRevision } from './file-resources.js';
import {CleanupIssue,visitDirectory,inventory,directory,info,readReceipt,type CleanupItem} from './cleanup-files.js';

export interface CleanupOptions { data_dir: string; retain_days?: number; max_entries?: number; run_ids?:string[]; signal?: AbortSignal }
const maxRunIds = 1000;
const runIds = z.preprocess(value => explicitItems(value, maxRunIds), z.array(runIdSchema).min(1).max(maxRunIds));
const selection = z.strictObject({
  data_dir: z.string().min(1),
  retain_days: z.number().int().min(0).max(36500).optional(),
  max_entries: z.number().int().min(1).max(100000).default(10000),
  run_ids: runIds.optional(),
  signal: z.instanceof(AbortSignal).optional(),
});
const explicitSelection = explicitFields(...Object.keys(selection.shape));
export function cleanupOptions(input: CleanupOptions) {
  // Parse before the first await. This also copies run_ids, so the caller
  // cannot accidentally change the selection between preview and deletion.
  const parsed = selection.safeParse(explicitSelection(input));
  if (!parsed.success)
    throw new CollectorError('CONFIG_INVALID','cleanup','Invalid retention, scan limit or run selection.');
  const options = parsed.data;
  return {options, limit:options.max_entries, signal:options.signal ?? new AbortController().signal};
}
export const protectedEntry=(paths:string[],reason:CleanupEntry['reason'],id:string|null=null):CleanupEntry=>({run_id:id,paths,decision:'protected',reason,bytes:null,files:null,eligible_after:null,lifecycle_state:null,snapshot_seq:null,source_id:null,local_retain_days:null,source_max_days:null});
async function checkWriter(path:string):Promise<void>{
  const owner = new ResourceScope(); let primary: unknown;
  try{const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw new Error();const db=owner.own('preview-writer',new DatabaseSync(path,{readOnly:true}),closeDatabase);db.exec('PRAGMA busy_timeout=0');db.prepare('PRAGMA schema_version').get();}
  catch(error){primary=error;if((error as {errcode?:number}).errcode===5||/database is locked/.test(String(error)))throw new CleanupIssue('busy');throw new CleanupIssue('invalid_journal');}
  finally{const failures=await owner.close();if(failures.length)throw decideCleanup(primary,failures)!;}
}
type Assessment = 'preview' | 'scan' | 'recheck';
async function retentionSnapshot(root: string, id: string, phase: Assessment, signal: AbortSignal) {
  try {
    if (phase !== 'recheck') await checkWriter(join(root, 'runs', id, 'writer.sqlite'));
    return await RunStore.retentionInfo(id, root);
  } catch (error) {
    if (error instanceof CollectorError && error.code !== 'CANCELLED') {
      // A read failure alone protects just this run. Both SQLite owners
      // attach an aggregate when release fails, including after a good read.
      if (!(error.cause instanceof AggregateError)) throw new CleanupIssue('invalid_journal');
      // Preserve the advisory preview for a single close failure, but mark
      // it incomplete. Never hide a simultaneous read error or cancellation.
      if (phase === 'preview' && !signal.aborted && error.cause.errors.length === 1)
        throw new CleanupIssue('unreadable');
    }
    throw error;
  }
}
export async function assessRun(root:string,id:string,options:CleanupOptions,consume:()=>void,phase:Assessment):Promise<{entry:CleanupEntry;items:CleanupItem[]}>{
  const paths=['runs/'+id],entry=protectedEntry(paths,'invalid_journal',id),signal=options.signal??new AbortController().signal;
  let items:CleanupItem[]=[];
  try{
    await directory(join(root,'runs'));await directory(join(root,'runs',id));
    if(await info(join(root,'cleanup'))){await directory(join(root,'cleanup'));if(await info(join(root,'cleanup',id))){entry.reason='cleanup_pending';return {entry,items};}}
    const exportRoot=await info(join(root,'exports'));
    if(exportRoot){await directory(join(root,'exports'));if(await info(join(root,'exports',id)))paths.push('exports/'+id);}
    const before=await retentionSnapshot(root,id,phase,signal),state=before.state;entry.lifecycle_state=state.lifecycle_state;entry.snapshot_seq=state.seq;entry.source_id=before.source_id;
    entry.local_retain_days=options.retain_days??before.retention.retain_days;entry.source_max_days=before.retention.source_max_days??null;
    if(state.resumable||['running','paused'].includes(state.lifecycle_state)){entry.reason='active_or_resumable';return {entry,items};}
    if(!state.finished_at||!['completed','failed','cancelled'].includes(state.lifecycle_state))return {entry,items};
    items=await inventory(join(root,'runs',id),'run',consume,signal,before.evidence,before.requestIds);
    if(paths.length===2)items.push(...await inventory(join(root,'exports',id),'exports',consume,signal));
    const after=await retentionSnapshot(root,id,phase,signal);if(JSON.stringify(after)!==JSON.stringify(before))throw new CleanupIssue('busy');
    const files=items.filter(x=>x.kind==='file'),bytes=files.reduce((n,x)=>n+x.size,0);if(!Number.isSafeInteger(bytes))throw new CleanupIssue('unsafe_entry');
    // Directory/lock mtimes may change merely by acquiring a lock. Content and
    // export mtimes extend local retention, but never extend the source maximum.
    // The report and Date.now() use whole milliseconds. Use the first
    // representable instant at or after the last content change.
    let modifiedNs = BigInt(Date.parse(state.finished_at)) * 1000000n;
    for (const file of files) {
      if (file.area === 'run' && /^writer\.sqlite/.test(file.path)) continue;
      const mtime = BigInt(file.mtime);
      if (mtime > modifiedNs) modifiedNs = mtime;
    }
    const modified = Number((modifiedNs + 999999n) / 1000000n);
    const localDeadline=modified+entry.local_retain_days*86400000;
    const deadline=Math.min(localDeadline,entry.source_max_days===null?Infinity:Date.parse(before.started_at)+entry.source_max_days*86400000);
    entry.bytes=bytes;entry.files=files.length;entry.eligible_after=new Date(deadline).toISOString();entry.reason=deadline<=Date.now()?'expired':'not_expired';entry.decision=entry.reason==='expired'?'candidate':'protected';
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    entry.reason = error instanceof CleanupIssue ? error.reason : 'unreadable';
  }
  return {entry,items};
}
export async function planCleanup(input: CleanupOptions): Promise<CleanupReport> {
  return scanCleanup(input);
}

export function checkCleanupTotal(bytes: number): void {
  if (!Number.isSafeInteger(bytes))
    throw new CollectorError('STORAGE_ERROR', 'cleanup', 'Cleanup byte total exceeds the safe integer range. Select fewer run IDs.');
}

// Only an apply needs to reserve the original logical sizes of pending
// receipts. Keep their revisions, without retaining the full inventories.
export interface PendingRevision extends FileRevision { bytes: number }
export async function scanCleanup(input: CleanupOptions, pending?: Map<string, PendingRevision>): Promise<CleanupReport> {
  const {options,limit,signal}=cleanupOptions(input);checkAbort(signal);let root:string;
  try{root=await safeDirectory(options.data_dir,false);}catch(error){if(error instanceof CollectorError)throw error;throw new CollectorError('STORAGE_ERROR','cleanup','Cannot read the data directory.');}
  const now=Date.now(),entries:CleanupEntry[]=[];let scanned=0,complete=true;
  const consume=()=>{checkAbort(signal);if(scanned>=limit){complete=false;throw new CleanupIssue('scan_limit');}scanned++;};
  const list=async(path:string)=>{const result=new Map<string,boolean>();await visitDirectory(path,e=>{consume();result.set(e.name,e.isDirectory()&&!e.isSymbolicLink());});return result;};
  try{
    const top=await list(root);
    for(const [name]of top)if(!['runs','exports','cleanup'].includes(name))entries.push(protectedEntry([name],'out_of_scope'));
    let runs=new Map<string,boolean>(),exports=new Map<string,boolean>();let unsafeExports=false;
    for(const name of ['runs','exports']){
      if(!top.has(name))continue;
      if(!top.get(name)){entries.push(protectedEntry([name],'unsafe_entry'));if(name==='exports')unsafeExports=true;continue;}
      try{const values=await list(join(root,name));if(name==='runs')runs=values;else exports=values;}
      catch(error){if(error instanceof CollectorError||error instanceof CleanupIssue)throw error;complete=false;entries.push(protectedEntry([name],'unreadable'));if(name==='exports')unsafeExports=true;}
    }
    for(const [id,isDirectory]of runs){
      checkAbort(signal);const paths=['runs/'+id];if(exports.has(id))paths.push('exports/'+id);
      if(!isDirectory||!runIdSchema.safeParse(id).success){entries.push(protectedEntry(paths,'unknown_entry'));continue;}
      if(options.run_ids&&!options.run_ids.includes(id)){entries.push(protectedEntry(paths,'not_selected',id));continue;}
      if(unsafeExports){entries.push(protectedEntry(paths,'unsafe_entry',id));continue;}
      const {entry}=await assessRun(root,id,{...options,signal},consume,pending ? 'scan' : 'preview');entries.push(entry);
      if (entry.reason === 'unreadable') complete = false;
      if (entry.reason === 'scan_limit') { complete = false; break; }
    }
    // A run entry already includes its exports, even for an unknown run ID.
    for(const [id]of exports)if(!runs.has(id))entries.push(protectedEntry(['exports/'+id],'unknown_entry'));
    if(top.has('cleanup')){
      const previous = new Map<string, CleanupEntry>();
      for (const entry of entries) {
        const path = entry.paths[0];
        if (path?.startsWith('runs/') || path?.startsWith('exports/')) previous.set(path.slice(path.indexOf('/') + 1),entry);
      }
      if(!top.get('cleanup'))entries.push(protectedEntry(['cleanup'],'unsafe_entry'));
      else for(const [id,isDirectory]of await list(join(root,'cleanup'))){
        checkAbort(signal);
        const valid = runIdSchema.safeParse(id).success;
        const e=protectedEntry(['cleanup/'+id],'invalid_cleanup_record',valid?id:null);
        // Keep any original paths with their receipt after a partial move.
        // Do not read or charge an unrelated receipt's potentially large inventory.
        const group = () => {
          const original = previous.get(id);
          if (!original) entries.push(e);
          else {
            e.paths.push(...original.paths);
            const output = 'exports/' + id;
            if (exports.has(id) && !e.paths.includes(output)) e.paths.push(output);
            Object.assign(original,e);
          }
        };
        if (valid && isDirectory && options.run_ids && !options.run_ids.includes(id)) {
          e.reason='not_selected'; group(); continue;
        }
        if(isDirectory&&valid)try{
          const revision: FileRevision = { current: undefined };
          const r = await readReceipt(root, id, revision);
          for (const _item of r.items) consume();
          if (r.state !== 'completed') pending?.set(id, { ...revision, bytes: r.bytes });
          e.reason = r.state === 'completed' ? 'cleanup_completed' : 'cleanup_pending';
          e.source_id = r.source_id;
          e.snapshot_seq = r.snapshot_seq;
        } catch (error) {
          if (!(error instanceof CleanupIssue)) throw error;
          if (error.reason === 'unreadable') complete = false;
          else if (error.reason !== 'invalid_cleanup_record') throw error;
          e.reason = error.reason;
        }
        // A conflicting receipt also protects the original run and exports.
        if (valid) group(); else entries.push(e);
      }
    }
  }catch(error){if(error instanceof CollectorError)throw error;complete=false;entries.push(protectedEntry([],error instanceof CleanupIssue?error.reason:'unreadable'));}
  // Completed and malformed receipts may not call consume() again.
  checkAbort(signal);
  const estimated = entries.reduce((n,e) => n + (e.decision === 'candidate' ? e.bytes! : 0), 0);
  checkCleanupTotal(estimated);
  return cleanupSchema.parse({schema_version:'4',operation:'cleanup_preview',dry_run:true,execution_supported:process.platform==='linux',advisory:true,generated_at:new Date(now).toISOString(),retain_days:options.retain_days??7,max_entries:limit,scanned_entries:scanned,scan_complete:complete,
    totals:{candidates:entries.filter(e=>e.decision==='candidate').length,protected:entries.filter(e=>e.decision==='protected').length,estimated_reclaimable_bytes:estimated},entries});
}
