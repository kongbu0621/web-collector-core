import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { adapterManifestSchema, type AdapterBinding } from './plugin-contract.js';
import { CollectorError } from '../contracts/errors.js';
import { hash } from '../contracts/hash.js';
import type { SourceConfig } from '../contracts/schemas.js';
export interface RegisteredAdapter { readonly binding: Readonly<AdapterBinding>; readonly code: string; readonly seed_urls: readonly string[] }
async function boundedRead(path:string):Promise<Buffer> {
  const file = await open(path,'r');
  try { const info=await file.stat(); if(!info.isFile() || info.size>1048576) throw new Error();
    const bytes=Buffer.alloc(1048577);let size=0;
    while(size<bytes.length){const read=await file.read(bytes,size,bytes.length-size,null);if(!read.bytesRead)break;size+=read.bytesRead;}
    if(size>1048576)throw new Error();return bytes.subarray(0,size);
  } finally {await file.close();}
}
// Holds immutable snapshots of explicitly registered local modules, not executable paths from source JSON.
export class AdapterRegistry {
  readonly #entries: ReadonlyMap<string, RegisteredAdapter>;
  private constructor(entries:Map<string,RegisteredAdapter>){this.#entries=entries;Object.freeze(this);}
  resolve(id:string,version:string):RegisteredAdapter|undefined{return this.#entries.get(id+'@'+version);}
  static async load(manifestPath:string):Promise<AdapterRegistry>{
    if(!isAbsolute(manifestPath))throw new CollectorError('CONFIG_INVALID','adapter_registry','Adapter manifest must be an absolute local path.');
    try{
      const path=await realpath(manifestPath),root=dirname(path);
      const manifest=adapterManifestSchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await boundedRead(path))));
      const entries=new Map<string,RegisteredAdapter>();
      for(const entry of manifest.adapters){
        const key=entry.id+'@'+entry.version;
        if(entries.has(key)||isAbsolute(entry.module)||!entry.module.endsWith('.mjs'))throw new Error();
        const file=await realpath(resolve(root,entry.module)),within=relative(root,file);
        if(!within||within==='..'||within.startsWith('..'+sep)||isAbsolute(within))throw new Error();
        const bytes=await boundedRead(file);
        if(createHash('sha256').update(bytes).digest('hex')!==entry.sha256)throw new Error();
        const code=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        const binding:AdapterBinding={api_version:'1',id:entry.id,version:entry.version,sha256:entry.sha256,seeds_hash:hash(entry.seed_urls)};
        entries.set(key,Object.freeze({binding:Object.freeze(binding),code,seed_urls:Object.freeze([...entry.seed_urls])}));
      }
      return new AdapterRegistry(entries);
    }catch{throw new CollectorError('CONFIG_INVALID','adapter_registry','Adapter manifest or pinned local module is invalid, inaccessible, outside its directory, or has a hash mismatch.');}
  }
}
export const loadAdapterRegistry=(manifestPath:string):Promise<AdapterRegistry>=>AdapterRegistry.load(manifestPath);
export function resolveAdapter(source:SourceConfig,registry?:AdapterRegistry):RegisteredAdapter|null{
  if(source.extraction.adapter!=='plugin')return null;
  const entry=registry instanceof AdapterRegistry?registry.resolve(source.extraction.id,source.extraction.version):undefined;
  if(!entry)throw new CollectorError('CAPABILITY_UNAVAILABLE','adapter_registry','The requested adapter ID and version are not explicitly registered.');
  return entry;
}
