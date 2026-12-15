import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {LocalLock} from './local-lock.js';
import {CollectorError} from '../contracts/errors.js';
import {StorageOwner} from './storage-owner.js';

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

// Register the admission lock before acquisition; release failures are part of
// opening the run, so a caller cannot retain a half-open store after rejection.
export async function withMaintenanceLock<T>(root: string, work: (lock: LocalLock) => Promise<T>): Promise<T> {
  const owner = new StorageOwner();
  const lock = owner.resources.own('maintenance-lock', new LocalLock(), lock => lock.close());
  let value: T;
  try {
    await lock.acquire(join(root, 'maintenance.sqlite'));
    value = await work(lock);
    lock.assertHeld();
  }
  catch (error) { return owner.fail(error); }
  await owner.close();
  return value;
}
