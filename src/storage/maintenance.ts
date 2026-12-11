import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {LocalLock} from './local-lock.js';
import {CollectorError} from '../contracts/errors.js';

// A stable lock outside run directories serializes opening a writer with cleanup.
// Writers retain their per-run lock after this short admission lock is released.
export async function maintenanceLock(root:string):Promise<LocalLock>{
  const lock=new LocalLock();await lock.acquire(join(root,'maintenance.sqlite'));return lock;
}
export async function assertRunAvailable(root:string,id:string):Promise<void>{
  try{
    const parent=await lstat(join(root,'cleanup'));
    if(!parent.isDirectory()||parent.isSymbolicLink())throw new CollectorError('STORAGE_ERROR','cleanup','The cleanup directory is unsafe.');
    await lstat(join(root,'cleanup',id));
    throw new CollectorError('RESUME_INCOMPATIBLE','cleanup','This run has entered cleanup; its ID cannot be reused or exported.');
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
