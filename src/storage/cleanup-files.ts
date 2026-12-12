import {lstat,opendir} from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { storageFailure } from './storage-owner.js';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {readBoundedUtf8} from './bounded-file.js';
import {writeAtomicFile} from './file-resources.js';
import {checkAbort} from '../contracts/errors.js';
import type {CleanupEntry} from '../contracts/schemas.js';

export class CleanupIssue extends Error{constructor(readonly reason:CleanupEntry['reason']){super(reason);}}
export const runIdPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const relativePath=z.string().max(4096).refine(p=>p===''||p.split('/').every(s=>s!==''&&s!=='.'&&s!=='..'&&!s.includes('\\')&&!s.includes('\0')));
export const itemSchema=z.strictObject({area:z.enum(['run','exports']),path:relativePath,kind:z.enum(['file','directory']),dev:z.string().regex(/^\d+$/),ino:z.string().regex(/^\d+$/),size:z.number().int().nonnegative(),mtime:z.string().regex(/^\d+$/)});
export type CleanupItem=z.infer<typeof itemSchema>;
export const receiptSchema=z.strictObject({schema_version:z.literal('1'),run_id:z.string().regex(runIdPattern),operation_id:z.string().uuid(),state:z.enum(['staging','deleting','completed']),created_at:z.string().datetime(),finished_at:z.string().datetime().nullable(),source_id:z.string().max(80),snapshot_seq:z.number().int().nonnegative(),bytes:z.number().int().nonnegative(),files:z.number().int().nonnegative(),items:z.array(itemSchema).max(100000)});
export type CleanupReceipt=z.infer<typeof receiptSchema>;
const receiptByteLimit=33554432;
export async function info(path:string){try{return await lstat(path,{bigint:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}
export async function directory(path:string){const s=await info(path);if(!s?.isDirectory()||s.isSymbolicLink())throw new CleanupIssue('unsafe_entry');return s;}
export async function readReceipt(root:string,id:string):Promise<CleanupReceipt>{
  await directory(join(root,'cleanup'));await directory(join(root,'cleanup',id));const path=join(root,'cleanup',id,'receipt.json');
  const s=await info(path);if(!s?.isFile()||s.isSymbolicLink()||s.nlink!==1n||s.size>BigInt(receiptByteLimit))throw new CleanupIssue('invalid_cleanup_record');
  try{
    const value=receiptSchema.parse(JSON.parse(await readBoundedUtf8(path,receiptByteLimit)));
    if(value.run_id!==id||new Set(value.items.map(x=>x.area+'/'+x.path)).size!==value.items.length)throw new Error();
    if(value.state!=='completed'&&(!value.items.some(x=>x.area==='run'&&x.path===''&&x.kind==='directory')||value.items.filter(x=>x.kind==='file').reduce((n,x)=>n+x.size,0)!==value.bytes||value.items.filter(x=>x.kind==='file').length!==value.files))throw new Error();
    if(value.state==='completed'&&(value.items.length||!value.finished_at||await info(join(root,'cleanup',id,'run'))||await info(join(root,'cleanup',id,'exports'))||await info(join(root,'runs',id))||await info(join(root,'exports',id))))throw new Error();
    if(value.state!=='completed'&&value.finished_at!==null)throw new Error();
    const directories=new Set(value.items.filter(x=>x.kind==='directory').map(x=>x.area+'/'+x.path));
    for(const x of value.items)if(x.path){const parent=x.path.includes('/')?x.path.slice(0,x.path.lastIndexOf('/')):'';if(!directories.has(x.area+'/'+parent))throw new Error();}
    return value;
  }catch{throw new CleanupIssue('invalid_cleanup_record');}
}
export async function writeReceipt(root:string,receipt:CleanupReceipt,preparingDirectory?:string, onCreate?:(file:{dev:bigint;ino:bigint})=>void):Promise<void>{
  const dir=preparingDirectory??join(root,'cleanup',receipt.run_id);await directory(dir);const temp=join(dir,'receipt-'+randomUUID()+'.tmp');
  const content=JSON.stringify(receiptSchema.parse(receipt))+'\n';
  // Never publish a receipt that recovery cannot read, before any run is moved.
  if(Buffer.byteLength(content)>receiptByteLimit)throw new Error('Cleanup receipt exceeds its byte limit');
  await writeAtomicFile(temp,join(dir,'receipt.json'),async file=>{if(onCreate)onCreate(await file.stat({bigint:true}));await file.writeFile(content);});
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
export async function inventory(path:string,area:'run'|'exports',consume:()=>void,signal:AbortSignal):Promise<CleanupItem[]>{
  const items:CleanupItem[]=[];
  async function walk(current:string,relative:string,depth:number){
    checkAbort(signal);if(depth>64)throw new CleanupIssue('unsafe_entry');const s=await info(current);
    if(!s||s.isSymbolicLink()||!s.isDirectory()&&!s.isFile()||s.isFile()&&s.nlink!==1n||s.size>BigInt(Number.MAX_SAFE_INTEGER))throw new CleanupIssue('unsafe_entry');
    if(!relativePath.safeParse(relative).success)throw new CleanupIssue('unsafe_entry');
    if(relative){
      const first=relative.split('/')[0]!;
      if(area==='exports'&&!/^[a-f0-9-]{36}\.(json|jsonl|csv|tmp)$/.test(first))throw new CleanupIssue('unknown_entry');
      if(area==='run'&&!/^(crawlee|(?:run|writer)\.sqlite(?:-journal|-wal|-shm)?|(?:config\.json|state\.json|records\.jsonl|events\.jsonl)(?:\.[a-f0-9-]{36}\.tmp)?)$/.test(first))throw new CleanupIssue('unknown_entry');
    }
    items.push({area,path:relative,kind:s.isDirectory()?'directory':'file',dev:String(s.dev),ino:String(s.ino),size:s.isFile()?Number(s.size):0,mtime:String(s.mtimeNs)});
    if(s.isDirectory())await visitDirectory(current,async entry=>{consume();await walk(join(current,entry.name),relative?relative+'/'+entry.name:entry.name,depth+1);});
  }
  await walk(path,'',0);return items;
}
export async function matches(path:string,item:CleanupItem):Promise<boolean>{
  const s=await info(path);return !!s&&!s.isSymbolicLink()&&String(s.dev)===item.dev&&String(s.ino)===item.ino&&
    (item.kind==='directory'?s.isDirectory():s.isFile()&&s.nlink===1n&&Number(s.size)===item.size&&String(s.mtimeNs)===item.mtime);
}
