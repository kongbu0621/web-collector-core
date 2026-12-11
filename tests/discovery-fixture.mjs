import http from 'node:http';
export async function discoveryFixture() {
  const hits=[]; const sockets=new Set();
  const server=http.createServer((req,res)=>{
    hits.push(req.url); const u=new URL(req.url,'http://localhost'), p=u.pathname;
    const html=body=>{res.setHeader('content-type','text/html; charset=utf-8');res.end(body);};
    const json=body=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(body));};
    if(p==='/robots.txt'){res.setHeader('content-type','text/plain');res.end('User-agent: *\nAllow: /\n');return;}
    if(p==='/pages'||p==='/dynamic-pages'){
      const n=Number(u.searchParams.get('page')||1), body=`<h1>Page ${n}</h1>${n<3?`<a class="next" href="?page=${n+1}">Next</a>`:''}`;
      return p==='/pages'?html(body):html(`<div id="app"></div><script>setTimeout(()=>{document.querySelector('#app').innerHTML=${JSON.stringify(body)}},50)</script>`);
    }
    if(p==='/plugin-list'){const n=Number(u.searchParams.get('page')||1);return json({kind:'listing',details:['/detail/'+n],next:n<2?'?page=2':null});}
    if(p==='/listing')return html(`<div id="listing"><a class="detail" href="/detail/${u.searchParams.get('page')||1}">Detail</a></div>${u.searchParams.has('page')?'':'<a class="next" href="?page=2">Next</a>'}`);
    if(p.startsWith('/detail/'))return html(`<article><h1>${p}</h1></article>`);
    if(p==='/links')return html('<h1>Links</h1><a class="detail" href="/detail/1">A</a><a class="detail" href="/detail/1">B</a><a class="detail" href="/outside">Outside</a><a class="detail" href="http://localhost/private">Other host</a><a class="detail" href="/detail/2?api_key=fixture-secret">Credential</a><a class="detail" href="#fragment">Fragment</a><a class="detail">Missing href</a>');
    if(p==='/loop'){const n=u.searchParams.get('page');return html(`<h1>Loop ${n}</h1><a class="next" href="?page=${n==='1'?2:1}">Next</a>`);}
    if(p==='/infinite'){const n=Number(u.searchParams.get('page')||0);return html(`<h1>${n}</h1><a class="next" href="?page=${n+1}">Next</a>`);}
    if(p==='/depth'){const n=Number(u.searchParams.get('n')||0);return html(`<h1>${n}</h1><a class="detail" href="?n=${n+1}">Child</a>`);}
    if(p==='/fanout')return html('<h1>Fanout</h1>'+Array.from({length:20},(_,i)=>`<a class="detail" href="/detail/${i}">D</a>`).join(''));
    if(p==='/redirect-list'){res.writeHead(302,{location:'/dir/list'});res.end();return;}
    if(p==='/dir/list')return html('<base href="/content/"><h1>Base</h1><a class="next" href="two">Next</a>');
    if(p==='/content/two')return html('<h1>Relative target</h1>');
    if(p==='/next-rejected')return html('<h1>Valid page</h1><a class="next" href="/detail/secret?api_key=fixture-secret">Next</a>');
    if(p==='/ambiguous')return html('<h1>Ambiguous</h1><a class="next" href="/detail/1">A</a><a class="next" href="/detail/2">B</a>');
    if(p==='/json-cursor'){const c=u.searchParams.get('cursor');return json({items:[{id:c??'start',value:0,unknown:null}],next_cursor:c===null?0:c==='0'?1:null});}
    if(p==='/json-loop')return json({items:[{id:'loop'}],next_cursor:0});
    if(p==='/json-next'){const n=Number(u.searchParams.get('page')||1);return json({items:[{id:String(n)}],next:n===1?'?page=2':null});}
    if(p==='/json-next-rejected')return json({items:[{id:'listing'}],next:'/json-detail/2?api_key=fixture-secret',links:['/json-detail/1']});
    if(p==='/json-links')return json({items:[{id:'listing'}],links:u.searchParams.has('bad')?'wrong-shape':['/json-detail/1','/json-detail/1','/json-detail/2?api_key=fixture-secret',42,'/json-detail/3']});
    if(p.startsWith('/json-detail/'))return json({items:[{id:p}],links:[]});
    if(p==='/export-data')return json({items:[{id:'=SUM(1,2)',text:'quoted "value", 中文\nline',zero:0,missing:null,nested:{ok:true,list:[1,2]}},{id:' \t＠formula',text:'normal',zero:0,missing:null,nested:[]}]});
    res.statusCode=404;html('<h1>Not found</h1>');
  });
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  return {base:`http://127.0.0.1:${server.address().port}`,hits,close:async()=>{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}};
}
export function discoverySource(extra={}) {
  return {schema_version:'4',source_id:'discovery',allowed_hosts:['127.0.0.1'],allowed_private_addresses:['127.0.0.1'],
    extraction:{adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']},
    limits:{min_interval_ms:0,http_timeout_ms:2000,run_timeout_ms:30000},...extra};
}
export const jsonExtraction={adapter:'json',records_path:['items'],fields:{id:['id'],value:['value'],unknown:['unknown']},required_fields:['id'],id_field:'id'};
