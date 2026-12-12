import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeDirectory, RunStore } from './run-store.js';
import { CollectorError, checkAbort } from '../contracts/errors.js';
import { cleanupSchema, type CleanupReport, type CleanupEntry } from '../contracts/schemas.js';
import {decideCleanup} from '../core/cleanup-decision.js';
import { ResourceScope } from '../core/resource-scope.js';
import {closeDatabase} from './storage-owner.js';
import {CleanupIssue,visitDirectory,runIdPattern,inventory,directory,info,readReceipt,type CleanupItem} from './cleanup-files.js';

export interface CleanupOptions { data_dir: string; retain_days?: number; max_entries?: number; run_ids?:string[]; signal?: AbortSignal }
export function cleanupOptions(options:CleanupOptions){
  const limit=options.max_entries??10000,days=options.retain_days;
  if(days!==undefined&&(!Number.isSafeInteger(days)||days<0||days>36500)||!Number.isSafeInteger(limit)||limit<1||limit>100000||options.run_ids!==undefined&&(!Array.isArray(options.run_ids)||!options.run_ids.length||options.run_ids.length>1000||options.run_ids.some(id=>!runIdPattern.test(id))))
    throw new CollectorError('CONFIG_INVALID','cleanup','Invalid retention, scan limit or run selection.');
  return {limit,signal:options.signal??new AbortController().signal};
}
export const protectedEntry=(paths:string[],reason:CleanupEntry['reason'],id:string|null=null):CleanupEntry=>({run_id:id,paths,decision:'protected',reason,bytes:null,files:null,eligible_after:null,lifecycle_state:null,snapshot_seq:null,source_id:null,local_retain_days:null,source_max_days:null});
async function checkWriter(path:string):Promise<void>{
  const owner = new ResourceScope(); let primary: unknown;
  try{const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw new Error();const db=owner.own('preview-writer',new DatabaseSync(path,{readOnly:true}),closeDatabase);db.exec('PRAGMA busy_timeout=0');db.prepare('PRAGMA schema_version').get();}
  catch(error){primary=error;if((error as {errcode?:number}).errcode===5||/database is locked/.test(String(error)))throw new CleanupIssue('busy');throw new CleanupIssue('invalid_journal');}
  finally{const failures=await owner.close();if(failures.length)throw decideCleanup(primary,failures)!;}
}
export async function assessRun(root:string,id:string,options:CleanupOptions,consume:()=>void,held=false):Promise<{entry:CleanupEntry;items:CleanupItem[]}>{
  const paths=['runs/'+id],entry=protectedEntry(paths,'invalid_journal',id),signal=options.signal??new AbortController().signal;
  let items:CleanupItem[]=[];
  try{
    await directory(join(root,'runs'));await directory(join(root,'runs',id));
    if(await info(join(root,'cleanup'))){await directory(join(root,'cleanup'));if(await info(join(root,'cleanup',id))){entry.reason='cleanup_pending';return {entry,items};}}
    const exportRoot=await info(join(root,'exports'));
    if(exportRoot){await directory(join(root,'exports'));if(await info(join(root,'exports',id)))paths.push('exports/'+id);}
    if(!held)await checkWriter(join(root,'runs',id,'writer.sqlite'));
    const before=await RunStore.retentionInfo(id,root),state=before.state;entry.lifecycle_state=state.lifecycle_state;entry.snapshot_seq=state.seq;entry.source_id=before.source_id;
    entry.local_retain_days=options.retain_days??before.retention.retain_days;entry.source_max_days=before.retention.source_max_days??null;
    if(state.resumable||['running','paused'].includes(state.lifecycle_state)){entry.reason='active_or_resumable';return {entry,items};}
    if(!state.finished_at||!['completed','failed','cancelled'].includes(state.lifecycle_state))return {entry,items};
    items=await inventory(join(root,'runs',id),'run',consume,signal);
    if(paths.length===2)items.push(...await inventory(join(root,'exports',id),'exports',consume,signal));
    if(!held)await checkWriter(join(root,'runs',id,'writer.sqlite'));
    const after=await RunStore.retentionInfo(id,root);if(JSON.stringify(after)!==JSON.stringify(before))throw new CleanupIssue('busy');
    const files=items.filter(x=>x.kind==='file'),bytes=files.reduce((n,x)=>n+x.size,0);if(!Number.isSafeInteger(bytes))throw new CleanupIssue('unsafe_entry');
    // Directory/lock mtimes may change merely by acquiring a lock. Content and
    // export mtimes extend local retention, but never extend the source maximum.
    const modified=files.filter(x=>!(x.area==='run'&&/^writer\.sqlite/.test(x.path))).reduce((latest,x)=>Math.max(latest,Number(BigInt(x.mtime)/1000000n)),Date.parse(state.finished_at));
    const localDeadline=modified+entry.local_retain_days*86400000;
    const deadline=Math.min(localDeadline,entry.source_max_days===null?Infinity:Date.parse(before.started_at)+entry.source_max_days*86400000);
    entry.bytes=bytes;entry.files=files.length;entry.eligible_after=new Date(deadline).toISOString();entry.reason=deadline<=Date.now()?'expired':'not_expired';entry.decision=entry.reason==='expired'?'candidate':'protected';
  }catch(error){if(error instanceof CollectorError&&error.code==='CANCELLED')throw error;entry.reason=error instanceof CleanupIssue?error.reason:error instanceof CollectorError?'invalid_journal':'unreadable';}
  return {entry,items};
}
export async function planCleanup(options: CleanupOptions): Promise<CleanupReport> {
  const {limit,signal}=cleanupOptions(options);checkAbort(signal);let root:string;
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
      if(!isDirectory||!runIdPattern.test(id)){entries.push(protectedEntry(paths,'unknown_entry'));continue;}
      if(options.run_ids&&!options.run_ids.includes(id)){entries.push(protectedEntry(paths,'not_selected',id));continue;}
      if(unsafeExports){entries.push(protectedEntry(paths,'unsafe_entry',id));continue;}
      const {entry}=await assessRun(root,id,{...options,signal},consume);entries.push(entry);if(entry.reason==='scan_limit'){complete=false;break;}
    }
    for(const [id]of exports)if(!runs.has(id)||!runIdPattern.test(id))entries.push(protectedEntry(['exports/'+id],'unknown_entry'));
    if(top.has('cleanup')){
      if(!top.get('cleanup'))entries.push(protectedEntry(['cleanup'],'unsafe_entry'));
      else for(const [id,isDirectory]of await list(join(root,'cleanup'))){
        const e=protectedEntry(['cleanup/'+id],'invalid_cleanup_record',runIdPattern.test(id)?id:null);entries.push(e);
        if(isDirectory&&runIdPattern.test(id))try{
          const r=await readReceipt(root,id);for(const _item of r.items)consume();e.reason=r.state==='completed'?'cleanup_completed':'cleanup_pending';e.source_id=r.source_id;e.snapshot_seq=r.snapshot_seq;
          if(r.state!=='completed'){
            // A crash can leave the run moved but its exports at the old path.
            // Report one cleanup group, not a misleading protected orphan too.
            const owned=new Set(['runs/'+id,'exports/'+id]);
            if(runs.has(id))e.paths.push('runs/'+id);if(exports.has(id))e.paths.push('exports/'+id);
            for(let i=entries.length-1;i>=0;i--)if(entries[i]!==e&&entries[i]!.paths.length&&entries[i]!.paths.every(p=>owned.has(p)))entries.splice(i,1);
          }
        }catch(error){if(error instanceof CollectorError||error instanceof CleanupIssue&&error.reason==='scan_limit')throw error;}
      }
    }
  }catch(error){if(error instanceof CollectorError)throw error;complete=false;entries.push(protectedEntry([],error instanceof CleanupIssue?error.reason:'unreadable'));}
  return cleanupSchema.parse({schema_version:'4',operation:'cleanup_preview',dry_run:true,execution_supported:process.platform==='linux',advisory:true,generated_at:new Date(now).toISOString(),retain_days:options.retain_days??7,max_entries:limit,scanned_entries:scanned,scan_complete:complete,
    totals:{candidates:entries.filter(e=>e.decision==='candidate').length,protected:entries.filter(e=>e.decision==='protected').length,estimated_reclaimable_bytes:entries.reduce((n,e)=>n+(e.decision==='candidate'?e.bytes??0:0),0)},entries});
}
