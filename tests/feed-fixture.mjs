import http from 'node:http';
export const rss = items => `<?xml version="1.0"?><rss version="2.0" xmlns:c="http://purl.org/rss/1.0/modules/content/" xmlns:d="http://purl.org/dc/elements/1.1/"><channel><title>Jobs</title><link>https://example.com/</link><description>Public jobs</description>${items}</channel></rss>`;
export const atom = entries => `<a:feed xmlns:a="http://www.w3.org/2005/Atom" xml:base="/articles/"><a:id>urn:feed:1</a:id><a:title>Jobs</a:title><a:updated>2026-12-11T00:00:00Z</a:updated><a:author><a:name>Feed Author</a:name></a:author>${entries}</a:feed>`;
export async function feedFixture(){
 const hits=[];
 const server=http.createServer((req,res)=>{
  hits.push(req.url);const url=new URL(req.url,'http://local');let body,media='application/rss+xml';
  if(url.pathname==='/robots.txt'){res.setHeader('content-type','text/plain');res.end('User-agent: *\nAllow: /');return;}
  switch(url.pathname){
   case '/rss':body=rss('<item><guid isPermaLink="false">0</guid><title>工具 &amp; Café</title><link>/jobs/1</link><description><![CDATA[<p>描述, "quoted"</p>]]></description><c:encoded><![CDATA[<p>完整正文</p>]]></c:encoded><pubDate>Fri, 11 Dec 2026 08:00:00 +0800</pubDate><d:creator>作者</d:creator><category>Code</category></item>');break;
   case '/changed':body=rss(`<item><guid isPermaLink="false">0</guid><title>Changed</title></item>`);break;
   case '/no-id':body=rss('<item><title>Link ID</title><link>/jobs/2</link></item><item><description>Description only</description></item>');break;
   case '/atom':media='application/atom+xml';body=atom('<a:entry xml:base="../news/"><a:id>urn:job:1</a:id><a:title type="html">Title &amp; More</a:title><a:updated>2026-12-11T01:00:00Z</a:updated><a:published>2026-12-10T23:00:00Z</a:published><a:link rel="self" href="/feed-entry"/><a:link rel="alternate" type="text/html" href="1"/><a:summary>Summary</a:summary><a:content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Body <b>bold</b></p></div></a:content><a:category term="Software"/></a:entry>');break;
   case '/external-content':media='application/atom+xml';body=atom('<a:entry><a:id>urn:external</a:id><a:title>External</a:title><a:updated>2026-12-11T00:00:00Z</a:updated><a:content src="/must-not-fetch" type="text/plain"/></a:entry>');break;
   case '/empty-rss':body=rss('');break;
   case '/empty-atom':media='application/atom+xml';body=atom('');break;
   case '/duplicate':body=rss('<item><guid isPermaLink="false">same</guid><title>A</title></item>'.repeat(2));break;
   case '/malformed':body=rss('<item><title>Broken</item>');break;
   case '/truncated':body=rss('<item><title>Cut</title></item>').slice(0,-10);break;
   case '/wrong-root':body='<html><body>Not a feed</body></html>';break;
   case '/wrong-namespace':media='application/atom+xml';body='<feed xmlns="https://wrong.invalid/"><entry/></feed>';break;
   case '/wrong-media':media='text/html';body=rss('');break;
   case '/missing-item':body=rss('<item><link>/jobs/3</link></item>');break;
   case '/empty-invalid':body='<rss version="2.0"><channel/></rss>';break;
   case '/rss1':body='<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>';break;
   case '/entity':body='<!DOCTYPE rss [<!ENTITY bad SYSTEM "http://127.0.0.1:'+server.address().port+'/must-not-fetch">]>'+rss('<item><title>&bad;</title></item>');break;
   case '/billion':body='<!DOCTYPE rss [<!ENTITY a "EXPANSION"><!ENTITY b "&a;&a;&a;">]>'+rss('<item><title>&b;</title></item>');break;
   case '/undefined-entity':body=rss('<item><title>&unknown;</title></item>');break;
   case '/expanded':media='application/atom+xml';body=atom('<a:entry><a:id>urn:expanded</a:id><a:title>Large</a:title><a:updated>2026-12-11T00:00:00Z</a:updated><a:content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">'+'<b>x</b>'.repeat(500)+'</div></a:content></a:entry>');break;
   case '/control':body=rss('<item><title>Bad\u0001character</title></item>');break;
   case '/unicode':body=rss('<item><title>Valid 😀 中文</title></item>');break;
   case '/deep':body=rss('<item><title>'+('<x>'.repeat(65))+'Deep'+('</x>'.repeat(65))+'</title></item>');break;
   case '/credentials':body=rss('<item><title>Private</title><link>/jobs/1?api_key=fixture-secret</link></item>');break;
   case '/too-many':body=rss('<item><title>A</title></item>'.repeat(3));break;
   default:res.statusCode=404;body='not found';
  }
  res.setHeader('content-type',media+'; charset=utf-8');res.end(body);
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return{base:`http://127.0.0.1:${server.address().port}`,hits,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));}};
}
export function feedSource(extra={}){return{schema_version:'4',source_id:'feed-fixture',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],extraction:{adapter:'feed'},limits:{min_interval_ms:0,http_timeout_ms:3000,run_timeout_ms:30000},...extra};}
