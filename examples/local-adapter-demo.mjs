import http from 'node:http';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {collect,loadAdapterRegistry,exportRun} from '../dist/index.js';

const root=process.argv[2]?resolve(process.argv[2]):await mkdtemp(join(tmpdir(),'collector-adapter-demo-'));
await mkdir(root,{recursive:true});
const sockets=new Set();
const site=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/robots.txt'){res.setHeader('content-type','text/plain');res.end('User-agent: *\nAllow: /\n');return;}
  if(url.pathname==='/list'){
    const n=Number(url.searchParams.get('page')||1);res.setHeader('content-type','application/json');
    res.end(JSON.stringify({kind:'listing',details:['/detail/'+n],next:n===1?'?page=2':null}));return;
  }
  if(url.pathname.startsWith('/detail/')){res.setHeader('content-type','text/html');res.end('<h1>Local item '+url.pathname.slice(8)+'</h1>');return;}
  res.statusCode=404;res.end();
});
site.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
await new Promise(done=>site.listen(0,'127.0.0.1',done));
try{
  const bundle=join(root,'adapter-bundle');await mkdir(bundle,{recursive:true});
  const code=await readFile(new URL('./adapters/mixed-pages.mjs',import.meta.url));await writeFile(join(bundle,'mixed-pages.mjs'),code);
  const manifest=join(bundle,'adapters.json'),sourcePath=join(bundle,'source.json');
  await writeFile(manifest,JSON.stringify({schema_version:'1',adapters:[{id:'mixed-pages',version:'1.0.0',module:'mixed-pages.mjs',sha256:createHash('sha256').update(code).digest('hex'),seed_urls:[`http://127.0.0.1:${site.address().port}/list`]}]},null,2));
  const source={schema_version:'4',source_id:'adapter-demo',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],
    extraction:{adapter:'plugin',id:'mixed-pages',version:'1.0.0',required_fields:['title']},limits:{min_interval_ms:0}};
  await writeFile(sourcePath,JSON.stringify(source,null,2));
  const adapter_registry=await loadAdapterRegistry(manifest);let final;
  for await(const event of collect(undefined,{source,data_dir:root,adapter_registry})){console.log(JSON.stringify(event));if(event.type==='run_finished')final=event.data;}
  if(final?.status!=='success'||final.counts.records!==2)throw new Error('Adapter demo did not complete');
  const exported=await exportRun(final.run_id,{data_dir:root,format:'json'});
  console.error(JSON.stringify({data_dir:root,manifest,source:sourcePath,summary:final,export:exported}));
}finally{for(const socket of sockets)socket.destroy();await new Promise(done=>site.close(done));}
