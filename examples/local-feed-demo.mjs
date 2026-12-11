import http from 'node:http';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collect,exportRun,planCleanup} from '../dist/index.js';
const server=http.createServer((req,res)=>{
 if(req.url==='/robots.txt'){res.setHeader('content-type','text/plain');res.end('User-agent: *\nAllow: /');return;}
 if(req.url==='/rss'){
  res.setHeader('content-type','application/rss+xml; charset=utf-8');
  res.end('<rss version="2.0"><channel><title>本地示例</title><link>https://example.com/</link><description>测试订阅</description><item><guid isPermaLink="false">rss-1</guid><title>RSS 示例项目</title><link>/job/1</link><description><![CDATA[<p>纯本地测试正文</p>]]></description></item></channel></rss>');
 }else{
  res.setHeader('content-type','application/atom+xml; charset=utf-8');
  res.end('<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:local:feed</id><title>本地示例</title><updated>2026-12-11T00:00:00Z</updated><entry><id>urn:local:job:2</id><title>Atom 示例项目</title><updated>2026-12-11T00:00:00Z</updated><link href="/job/2"/><content type="text">纯本地测试正文</content></entry></feed>');
 }
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const data_dir=process.argv[2]??await mkdtemp(join(tmpdir(),'collector-feed-demo-'));
process.stderr.write(`Local fixture data: ${data_dir}\n`);
try{
 const source={schema_version:'4',source_id:'local-feed-demo',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],extraction:{adapter:'feed'},limits:{min_interval_ms:0}};
 const base=`http://127.0.0.1:${server.address().port}`;let summary;
 for await(const e of collect({schema_version:'4',source_id:source.source_id,seed_urls:[base+'/rss',base+'/atom']},{source,data_dir})){
  process.stdout.write(JSON.stringify(e)+'\n');if(e.type==='run_finished')summary=e.data;
 }
 if(summary?.status!=='success')process.exitCode=4;
 else{
  process.stderr.write(JSON.stringify(await exportRun(summary.run_id,{data_dir,format:'json'}))+'\n');
  process.stderr.write(JSON.stringify(await planCleanup({data_dir}))+'\n');
 }
}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
