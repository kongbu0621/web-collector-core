import {mkdir,rename,unlink,rmdir} from 'node:fs/promises';
import { lstatSync, type BigIntStats } from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {CollectorError,checkAbort} from '../contracts/errors.js';
import {cleanupResultSchema,type CleanupResult,type CleanupEntry} from '../contracts/schemas.js';
import {safeDirectory,syncDirectory} from './run-store.js';
import {LocalLock} from './local-lock.js';
import {StorageOwner, storageFailure} from './storage-owner.js';
import type {FileRevision} from './file-resources.js';
import {withMaintenanceLock} from './maintenance.js';
import {scanCleanup,assessRun,cleanupOptions,checkCleanupTotal,type CleanupOptions,type PendingRevision} from './cleanup.js';
import {
  CleanupIssue, visitDirectory, info, directory, matchesItem, requireCurrentItem, requireCurrentReceipt,
  requireVacant, checkReceipt, readReceipt, writeReceipt, requireAbsentArea, type CleanupReceipt, type CleanupItem,
} from './cleanup-files.js';

type ResultEntry=CleanupResult['entries'][number];
const resultEntry=(entry:CleanupEntry):ResultEntry=>({run_id:entry.run_id,paths:entry.paths,outcome:'protected',reason:entry.reason,receipt_path:null,bytes:0,files:0});

async function verifyArea(root:string,items:CleanupItem[],signal:AbortSignal,missing?:Set<CleanupItem>,
  observed?: Map<string, BigIntStats>){
  const expected=new Map(items.map(x=>[x.path,x]));const seen=new Set<string>();
  async function visit(path:string,relative:string){
    checkAbort(signal);
    const item = expected.get(relative);
    const current = item && await info(path);
    if (!item || !current || !matchesItem(current, item)) throw new CleanupIssue('unsafe_entry');
    seen.add(relative);
    if (item.kind === 'directory') {
      observed?.set(path, current);
      await visitDirectory(path,entry=>visit(join(path,entry.name),relative?relative+'/'+entry.name:entry.name));
    }
  }
  if(await info(root))await visit(root,'');
  if (seen.size === items.length) return;
  if (!missing) throw new CleanupIssue('unsafe_entry');
  // A missing child may be the result of an unlink/rmdir whose sync failed.
  // Only sync surviving parents, once each. The receipt directory covers
  // the case where an entire area has already been removed.
  const parents = new Set<string>();
  for (const item of items) {
    const { path } = item;
    if (seen.has(path)) continue;
    missing.add(item);
    if (!path) continue;
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (seen.has(parent)) parents.add(parent);
  }
  for (const parent of parents) {
    checkAbort(signal);
    const path = join(root, parent);
    if (!matchesItem(await info(path), expected.get(parent)!)) throw new CleanupIssue('unsafe_entry');
    await syncDirectory(path);
  }
}
async function continueCleanup(root:string,receipt:CleanupReceipt,revision:FileRevision,signal:AbortSignal,maintenance:LocalLock,writer:LocalLock):Promise<void>{
  const cleanup = join(root, 'cleanup'), folder = join(cleanup, receipt.run_id);
  await directory(cleanup);
  await directory(folder);
  // Seeing a receipt after a restart does not imply that the parent sync
  // after its publication succeeded. Require it before moving any data.
  await syncDirectory(cleanup);
  // The inventory can outlive a lengthy scan. Each destructive step needs
  // both the original item and the receipt that authorized its removal.
  const receiptPath = join(folder, 'receipt.json');
  const stagedWriter = join(folder, 'run', 'writer.sqlite');
  const isWriter = (item: CleanupItem) => item.area === 'run' && item.path === 'writer.sqlite';
  const hasWriter = receipt.items.some(isWriter);
  const checkLocksAndSignal = (writerPath?: string): undefined => {
    maintenance.assertHeld();
    if (hasWriter && writerPath) writer.assertUnchangedAt(writerPath);
    checkAbort(signal);
  };
  const directories = new Map<string, CleanupItem>();
  for (const item of receipt.items) {
    if (item.kind === 'directory') directories.set(item.area + '/' + item.path, item);
  }
  // The receipt can stay unchanged while another process recreates a
  // detached path. Check only the fixed set of roots, not the entire inventory.
  const hasExports = directories.has('exports/');
  const originalRun = join(root, 'runs', receipt.run_id);
  const originalExports = join(root, 'exports', receipt.run_id);
  const stagedExports = join(folder, 'exports');
  const requireDetached = (moving?: CleanupItem['area']) => {
    if (moving !== 'run') requireVacant(originalRun);
    if (!moving || !hasExports) requireVacant(originalExports);
    if (!hasExports) requireVacant(stagedExports);
  };
  // The receipt check may yield to other filesystem work. Validate the
  // bounded path from its inventoried root down, then issue the operation
  // without another await. This cannot make separate OS calls atomic.
  const checkRemoval = (base: string, item: CleanupItem, writerPath?: string) => {
    if (item.path) {
      let parent = '';
      requireCurrentItem(base, directories.get(item.area + '/'));
      for (const part of item.path.split('/').slice(0, -1)) {
        parent = parent ? parent + '/' + part : part;
        requireCurrentItem(join(base, parent), directories.get(item.area + '/' + parent));
      }
    }
    requireCurrentItem(join(base, item.path), item);
    checkLocksAndSignal(writerPath);
    requireCurrentReceipt(receiptPath, revision);
    requireDetached();
  };
  const areas=['run','exports'] as const;
  const verifyStaged = async (missing?: Set<CleanupItem>, observed?: Map<string, BigIntStats>) => {
    for (const area of areas) {
      if (await info(area === 'run' ? originalRun : originalExports)) throw new CleanupIssue('unsafe_entry');
      await verifyArea(join(folder, area), receipt.items.filter(x => x.area === area), signal, missing, observed);
    }
  };
  // Only a receipt already in deletion on entry can have prior removals.
  // Changing the phase below does not authorize gaps in this invocation.
  const missing = receipt.state === 'deleting' ? new Set<CleanupItem>() : undefined;
  // An inventory without exports cannot account for either export path.
  // Stop before moving the run, even when resuming an interrupted cleanup.
  if (!hasExports)
    await requireAbsentArea(root, receipt.run_id, 'exports');
  if(receipt.state==='staging'){
    // Detach the run first. Even old clients cannot open its writer after this
    // rename. A durable receipt blocks new clients in the crash-before-rename gap.
    for(const area of areas){
      const items=receipt.items.filter(x=>x.area===area);if(!items.length)continue;
      const parent = join(root, area === 'run' ? 'runs' : 'exports');
      const original = join(parent, receipt.run_id), staged = join(folder, area);
      await directory(parent);
      const from=await info(original),to=await info(staged);
      if(!!from===!!to)throw new CleanupIssue('unsafe_entry');
      if(to)await verifyArea(staged,items,signal);
      else {
        await verifyArea(original,items,signal);
        await checkReceipt(receiptPath, revision);
        requireCurrentItem(original, directories.get(area + '/'));
        requireVacant(staged);
        checkLocksAndSignal(area === 'run' ? join(original, 'writer.sqlite') : stagedWriter);
        requireCurrentReceipt(receiptPath, revision);
        requireDetached(area);
        await rename(original,staged);
      }
      // A previous attempt may have stopped after rename or either sync.
      // Confirm both sides before moving the next area or advancing the receipt.
      await syncDirectory(parent);
      await syncDirectory(folder);
    }
    await checkReceipt(receiptPath, revision);
    checkLocksAndSignal(stagedWriter);
    // Publishing 'deleting' allows a later invocation to accept missing items.
    // Capture directory revisions during the last walk. Moving a nested entry
    // changes its immediate parent, but may leave the root untouched.
    const observed = new Map<string, BigIntStats>();
    const stagedRun = join(folder, 'run');
    const checkDirectory = (before: BigIntStats, now: BigIntStats | null | undefined) => {
      if (!now?.isDirectory() || now.dev !== before.dev || now.ino !== before.ino ||
          now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs)
        throw new CleanupIssue('unsafe_entry');
    };
    const verifyTransition = async () => {
      checkLocksAndSignal(stagedWriter);
      await verifyStaged(undefined, observed);
      // Keep the potentially large nested scan cancellable. Only the two
      // top-level checks need to run synchronously at the rename boundary.
      for (const [path, before] of observed) {
        if (path === stagedRun || path === stagedExports) continue;
        checkAbort(signal);
        checkDirectory(before, await info(path));
      }
    };
    receipt.state = 'deleting';
    await writeReceipt(root, receipt, folder, revision, () => {
      checkLocksAndSignal(stagedWriter);
      requireDetached();
      for (const path of [stagedRun, stagedExports]) {
        const before = observed.get(path);
        if (before) checkDirectory(before, lstatSync(path, { bigint: true, throwIfNoEntry: false }));
      }
    }, verifyTransition);
  } else {
    // The deleting receipt may itself have been renamed just before a
    // failed sync. Do not start irreversible work until that sync succeeds.
    await syncDirectory(folder);
  }
  await verifyStaged(missing);
  // A later disappearance or reappearance contradicts this scan. Never
  // silently skip a verified item or remove a path that was absent.
  const stillPresent = async (path: string, item: CleanupItem) => {
    const expected = !missing?.has(item);
    const present = (await info(path)) !== null;
    if (present !== expected) throw new CleanupIssue('unsafe_entry');
    return present;
  };
  // Use an explicit inventory, never recursive rm. Unknown entries and links
  // stop this group; partial removal remains resumable from the same receipt.
  // The writer is the last file removed. A retry without it can finish
  // removing empty directories, but cannot unlink any remaining file.
  const files=receipt.items.filter(x=>x.kind==='file').sort((a,b)=>Number(isWriter(a))-Number(isWriter(b)));
  for(const item of files){
    checkAbort(signal);const base=join(folder,item.area),path=join(base,item.path);if(!await stillPresent(path,item))continue;
    await checkReceipt(receiptPath, revision);
    checkRemoval(base, item, stagedWriter);
    await unlink(path);await syncDirectory(join(path,'..'));
  }
  for(const item of receipt.items.filter(x=>x.kind==='directory').sort((a,b)=>(b.path?b.path.split('/').length:0)-(a.path?a.path.split('/').length:0))){
    checkAbort(signal);const base=join(folder,item.area),path=join(base,item.path);if(!await stillPresent(path,item))continue;
    await checkReceipt(receiptPath, revision);
    checkRemoval(base, item);
    await rmdir(path);await syncDirectory(join(path,'..'));
  }
  await checkReceipt(receiptPath, revision);
  checkLocksAndSignal();
  receipt.state = 'completed';
  receipt.finished_at = new Date().toISOString();
  receipt.items = [];
  // The writer is already removed. The maintenance lock still owns this transition.
  await writeReceipt(root, receipt, folder, revision, () => checkLocksAndSignal());
}

// Only the unpublished, exclusively created directory is temporary. Never
// recursively remove unknown contents or a published recovery receipt.
async function publishReceipt(owner: StorageOwner, root: string, receipt: CleanupReceipt, revision: FileRevision,
  signal: AbortSignal, maintenance: LocalLock, writer: LocalLock) {
  const dir = join(root, 'cleanup'), path = join(dir, 'prepare-' + receipt.operation_id);
  const file = join(path, 'receipt.json');
  let folder: {dev: bigint; ino: bigint} | undefined;
  // Removing the receipt yields to other filesystem work. Even an empty
  // directory at the same path may now belong to a different operation.
  const checkFolder = () => {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!folder || !current?.isDirectory() || current.dev !== folder.dev || current.ino !== folder.ino)
      throw storageFailure();
  };
  const pending = owner.resources.defer('unpublished-receipt', async () => {
    if (!folder) return;
    try {
      checkFolder();
      if (await info(file)) {
        await checkReceipt(file, revision);
        checkFolder();
        requireCurrentReceipt(file, revision);
        await unlink(file);
      }
      checkFolder();
      await rmdir(path);
      await syncDirectory(dir);
    } catch { throw storageFailure(); }
  }, 0);
  await mkdir(path, { mode: 0o700 });
  folder = await directory(path);
  await writeReceipt(root, receipt, path, revision);
  await checkReceipt(file, revision);
  // Once staged the writer file moves with the run. Verify its original
  // name while still in the preparation phase, before publishing a receipt.
  const destination = join(dir, receipt.run_id);
  requireVacant(destination);
  maintenance.assertHeld();
  writer.assertUnchangedAt(join(root, 'runs', receipt.run_id, 'writer.sqlite'));
  checkAbort(signal);
  checkFolder();
  requireCurrentReceipt(file, revision);
  await rename(path, destination);
  pending.disown();
}

export async function executeCleanup(input:CleanupOptions):Promise<CleanupResult>{
  if(process.platform!=='linux')throw new CollectorError('CAPABILITY_UNAVAILABLE','cleanup','Cleanup execution is currently enabled only on Linux. Preview remains available.');
  const {options,limit,signal}=cleanupOptions(input);checkAbort(signal);let root:string;
  try{root=await safeDirectory(options.data_dir,false);}catch(error){if(error instanceof CollectorError)throw error;throw new CollectorError('STORAGE_ERROR','cleanup','Cannot read the data directory.');}
  return withMaintenanceLock(root, async maintenance => {
    const entries:ResultEntry[]=[];let complete=true,cancelled=false,remaining=limit;
    const consume=()=>{checkAbort(signal);if(--remaining<0)throw new CleanupIssue('scan_limit');};
    const pendingRevisions = new Map<string, PendingRevision>();
    const preview = await scanCleanup({...options,data_dir:root,signal}, pendingRevisions);
    complete = preview.scan_complete;
    // The result counts entire inventories even when a previous invocation
    // already removed the files. Check the whole batch before moving anything.
    let reservedBytes = preview.totals.estimated_reclaimable_bytes;
    if (complete) {
      for (const prior of pendingRevisions.values()) reservedBytes += prior.bytes;
      checkCleanupTotal(reservedBytes);
    }
    if (!complete) {
      const reason = preview.entries.some(entry => entry.reason === 'scan_limit') ? 'scan_limit' : 'unreadable';
      for (const entry of preview.entries) {
        const result = resultEntry(entry);
        if (entry.decision === 'candidate') result.reason = reason;
        entries.push(result);
      }
    }
    else for(const entry of preview.entries){
      const pending=entry.reason==='cleanup_pending'&&entry.paths[0]?.startsWith('cleanup/');
      const selected=!options.run_ids||!!entry.run_id&&options.run_ids.includes(entry.run_id);
      const result=resultEntry(entry);entries.push(result);
      if(!selected){if(entry.run_id)result.reason='not_selected';continue;}
      if(entry.decision!=='candidate'&&!pending)continue;
      if(signal.aborted){cancelled=true;result.reason='cancelled';if(pending){result.outcome='pending';result.receipt_path='cleanup/'+entry.run_id+'/receipt.json';}continue;}
      const id=entry.run_id!;
      const owner = new StorageOwner();
      const lock = owner.resources.own('cleanup-writer', new LocalLock(), lock => lock.close(), 10);
      let receipt:CleanupReceipt|undefined, primary:unknown;
      const prior = pendingRevisions.get(id);
      const revision: FileRevision = prior ?? { current: undefined };
      // Keep room for later runs. Replace this reservation with the actual
      // logical size on success and release it on failure or protection.
      reservedBytes -= prior?.bytes ?? entry.bytes!;
      try{
        if(pending){
          if (!revision.current) throw new CleanupIssue('invalid_cleanup_record');
          receipt=await readReceipt(root,id,revision);
          if (receipt.state === 'completed') { result.reason = 'cleanup_completed'; continue; }
          if (receipt.bytes !== prior?.bytes) throw new CleanupIssue('invalid_cleanup_record');
          if(receipt.items.length>remaining)throw new CleanupIssue('scan_limit');remaining-=receipt.items.length;
          const original=join(root,'runs',id,'writer.sqlite'),staged=join(root,'cleanup',id,'run','writer.sqlite');
          await directory(join(root,'cleanup'));await directory(join(root,'cleanup',id));
          if(await info(join(root,'runs',id))){await directory(join(root,'runs'));await directory(join(root,'runs',id));if(await info(original))await lock.acquire(original,false);}
          else if(await info(join(root,'cleanup',id,'run'))){await directory(join(root,'cleanup',id,'run'));if(await info(staged))await lock.acquire(staged,false);}
        }else{
          await directory(join(root,'runs'));await directory(join(root,'runs',id));
          await lock.acquire(join(root,'runs',id,'writer.sqlite'),false);
          const candidate=await assessRun(root,id,{...options,signal},consume,'recheck');
          // Revalidation is local to this run. Report an incomplete inventory
          // as a failed operation and leave the original paths untouched.
          if (candidate.entry.reason === 'unreadable' || candidate.entry.reason === 'scan_limit')
            throw new CleanupIssue(candidate.entry.reason);
          checkAbort(signal);
          if(candidate.entry.decision!=='candidate'){result.reason=candidate.entry.reason;continue;}
          result.paths = candidate.entry.paths;
          if (!Number.isSafeInteger(reservedBytes + candidate.entry.bytes!)) throw new CleanupIssue('unsafe_entry');
          const dir=join(root,'cleanup');await mkdir(dir,{recursive:true,mode:0o700});await directory(dir);await syncDirectory(root);
          const operation_id=randomUUID();
          const prepared:CleanupReceipt={schema_version:'1',run_id:id,operation_id,state:'staging',created_at:new Date().toISOString(),finished_at:null,source_id:candidate.entry.source_id!,snapshot_seq:candidate.entry.snapshot_seq!,bytes:candidate.entry.bytes!,files:candidate.entry.files!,items:candidate.items};
          await publishReceipt(owner,root,prepared,revision,signal,maintenance,lock);receipt=prepared;
        }
        result.receipt_path='cleanup/'+id+'/receipt.json';
        await continueCleanup(root,receipt,revision,signal,maintenance,lock);
        reservedBytes += receipt.bytes;
        result.outcome='deleted';result.reason='expired';result.bytes=receipt.bytes;result.files=receipt.files;
      }catch(error){
        primary=error;
        if(signal.aborted && error instanceof CollectorError && error.code==='CANCELLED'){cancelled=true;result.reason='cancelled';}
        else result.reason=error instanceof CleanupIssue?error.reason:error instanceof CollectorError&&error.code==='RESUME_INCOMPATIBLE'?'busy':'storage_error';
        if(receipt){result.outcome='pending';result.receipt_path='cleanup/'+id+'/receipt.json';}
        else result.outcome=result.reason==='busy'?'protected':'failed';
      }finally{
        // Lock/temporary cleanup failure must not be converted into success
        // or cancellation by the per-run report.
        try { await owner.close(); }
        catch (error) { if (primary !== undefined) return owner.fail(primary); throw error; }
      }
    }
    const totals={deleted_runs:entries.filter(e=>e.outcome==='deleted').length,protected:entries.filter(e=>e.outcome==='protected').length,pending:entries.filter(e=>e.outcome==='pending').length,failed:entries.filter(e=>e.outcome==='failed').length,deleted_bytes:entries.reduce((n,e)=>n+e.bytes,0),deleted_files:entries.reduce((n,e)=>n+e.files,0)};
    return cleanupResultSchema.parse({schema_version:'4',operation:'cleanup_execute',dry_run:false,status:cancelled?'cancelled':!complete||totals.pending||totals.failed?'partial':'completed',generated_at:new Date().toISOString(),scan_complete:complete,totals,entries});
  });
}
