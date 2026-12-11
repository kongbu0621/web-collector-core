import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,appendFile} from 'node:fs/promises';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readBoundedFile,readBoundedUtf8} from '../dist/storage/bounded-file.js';
async function setup(t){const root=await mkdtemp(join(tmpdir(),'collector-bounded-file-'));t.after(()=>rm(root,{recursive:true,force:true}));return join(root,'input.json');}
test('bounded regular files accept the exact UTF-8 byte limit across chunks and reject the next byte',async t=>{
 const path=await setup(t),text='x'.repeat(65535)+'中文',bytes=Buffer.from(text);await writeFile(path,bytes);
 assert.deepEqual(await readBoundedFile(path,bytes.length),bytes);assert.equal(await readBoundedUtf8(pathToFileURL(path),bytes.length),text);
 await assert.rejects(()=>readBoundedFile(path,bytes.length-1));
 await writeFile(path,Buffer.from([0xff]));await assert.rejects(()=>readBoundedUtf8(path,1));
 await writeFile(path,'');assert.equal(await readBoundedUtf8(path,1),'');
});
test('a file growing after stat cannot escape the read budget and the handle closes on rejection',async t=>{
 const path=await setup(t),limit=70000;await writeFile(path,'start');
 const original=fs.promises.open;let read=0,closed=false;
 fs.promises.open=async(...args)=>{
  const file=await original(...args);if(args[0]!==path)return file;
  const stat=file.stat.bind(file),readFile=file.read.bind(file),close=file.close.bind(file);
  file.stat=async(...values)=>{const before=await stat(...values);await appendFile(path,Buffer.alloc(limit+1));return before;};
  file.read=async(...values)=>{const result=await readFile(...values);read+=result.bytesRead;return result;};
  file.close=async()=>{closed=true;return close();};return file;
 };syncBuiltinESMExports();
 try{await assert.rejects(()=>readBoundedFile(path,limit));assert.ok(read>0&&read<=limit+1);assert.equal(closed,true);}finally{fs.promises.open=original;syncBuiltinESMExports();}
});
