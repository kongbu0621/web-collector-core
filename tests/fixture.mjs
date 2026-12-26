import http from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

export async function fixture({ slowResponseMs = 3000 } = {}) {
  const hits = []; const sockets = new Set();
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, method: req.method, headers: req.headers, time: performance.now() });
    const url = new URL(req.url, 'http://localhost');
    const html = body => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(body); };
    if (url.pathname === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end('User-agent: *\nDisallow: /denied\n'); return; }
    if (url.pathname === '/denied') return html('<h1>Never requested</h1>');
    if (url.pathname === '/dynamic') return html('<div id="app"></div><script>setTimeout(()=>document.querySelector("#app").innerHTML="<h1>Rendered by JavaScript</h1>",100)</script>');
    if (url.pathname === '/fingerprint') return html('<h1></h1><script>document.querySelector("h1").textContent=JSON.stringify({webdriver:navigator.webdriver,ua:navigator.userAgent,language:navigator.language,width:screen.width})</script>');
    if (url.pathname === '/bot-check') return html('<div id="app"></div><script>document.querySelector("#app").innerHTML=navigator.webdriver ? `<div id="challenge-form">Automation detected</div>` : `<h1>Local engine check passed</h1>`</script>');
    if (url.pathname === '/set-session') { res.setHeader('set-cookie', 'fixture_session=private-fixture; Path=/; HttpOnly; SameSite=Lax'); return html('<h1>Saved</h1><script>localStorage.setItem("fixture_state","saved")</script>'); }
    if (url.pathname === '/read-session') return html('<h1></h1><script>document.querySelector("h1").textContent='+JSON.stringify((req.headers.cookie ?? '').includes('fixture_session=private-fixture')?'cookie:yes':'cookie:no')+'+"/storage:"+(localStorage.getItem("fixture_state")||"none")</script>');
    if (url.pathname === '/read-http-session') return html('<h1>'+((req.headers.cookie ?? '').includes('fixture_session=private-fixture')?'cookie:yes':'cookie:no')+'</h1>');
    if (url.pathname === '/post-readonly') return html('<h1>Loading</h1><script>fetch("/readonly-query",{method:"POST",body:"query=fixture"}).then(r=>r.text()).then(t=>{document.querySelector("h1").textContent=t;document.querySelector("h1").id="ready"})</script>');
    if (url.pathname === '/readonly-query') { let body=''; req.on('data', chunk=>body+=chunk); req.on('end',()=>{res.setHeader('content-type','text/plain');res.end(body==='query=fixture'?'Read-only result':'Invalid query');});return; }
    if (url.pathname === '/post-request') return html('<h1>Not complete</h1><script>fetch("/write",{method:"POST"}).then(()=>document.querySelector("h1").id="ready")</script>');
    if (url.pathname === '/login') return html('<form id="login"></form><h1>Login</h1>');
    if (url.pathname === '/click') return html('<button id="more" onclick="document.querySelector(&quot;h1&quot;).textContent=&quot;After click&quot;">More</button><h1>Before click</h1>');
    if (url.pathname === '/ok') return html('<h1>测试项目 Café</h1><p>Public fixture</p>');
    if (url.pathname === '/query') return html(`<h1>${url.searchParams.get('id')}</h1>`);
    if (url.pathname === '/challenge') return html('<title>Just a moment...</title><h1>Challenge</h1><div id="challenge-form"></div>');
    if (url.pathname === '/article') return html('<h1>How CAPTCHA works</h1><p>An article mentioning captcha.</p>');
    if (url.pathname === '/invalid') return html('<p>No title</p>');
    if (url.pathname === '/empty') return html('<div class="empty">No results</div>');
    if (url.pathname === '/items') return html('<article data-id="a"><h1>First</h1></article><article data-id="b"><h1>Second</h1></article>');
    if (url.pathname === '/partial-items') return html('<article><h1>First</h1></article><article><p>Missing title</p></article>');
    if (url.pathname === '/json' || url.pathname === '/json-empty') {
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ items: url.pathname === '/json-empty' ? [] : [{ id: 'a', title: 'Project', amount: 0 }] })); return;
    }
    if (url.pathname === '/json-bad') { res.setHeader('content-type', 'application/json'); res.end('{broken'); return; }
    if (url.pathname === '/latin') { res.setHeader('content-type', 'text/html; charset=iso-8859-1'); res.end(Buffer.from('<h1>Caf\xe9</h1>', 'latin1')); return; }
    if (url.pathname === '/large') return html('<h1>' + 'x'.repeat(10000) + '</h1>');
    if (url.pathname === '/gzip') { res.setHeader('content-type', 'text/html'); res.setHeader('content-encoding', 'gzip'); res.end(gzipSync('<h1>' + 'x'.repeat(10000) + '</h1>')); return; }
    if (url.pathname === '/slow') { const timer = setTimeout(() => html('<h1>Too late</h1>'), slowResponseMs); res.on('close', () => clearTimeout(timer)); return; }
    if (url.pathname === '/slow-body') { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<h1>'); const timer = setTimeout(() => res.end('Late</h1>'), 3000); res.on('close', () => clearTimeout(timer)); return; }
    if (url.pathname === '/redirect-denied') { res.writeHead(302, { location: '/denied' }); res.end(); return; }
    if (url.pathname === '/retry-once') { if (hits.filter(h => h.url === req.url).length === 1) res.statusCode = 503; return html('<h1>Retried</h1>'); }
    if (url.pathname === '/rate-once') { if (hits.filter(h => h.url === req.url).length === 1) { res.statusCode = 429; res.setHeader('retry-after', '1'); } return html('<h1>Recovered</h1>'); }
    if (url.pathname === '/redirect') { res.writeHead(302, { location: '/ok' }); res.end(); return; }
    if (url.pathname === '/loop') { res.writeHead(302, { location: '/loop' }); res.end(); return; }
    if (url.pathname === '/offsite') { res.writeHead(302, { location: 'http://localhost:' + server.address().port + '/ok' }); res.end(); return; }
    if (url.pathname === '/secret-redirect') { res.writeHead(302, { location: '/ok?api_key=fixture-secret' }); res.end(); return; }
    if (/^\/status\//.test(url.pathname)) { res.statusCode = Number(url.pathname.split('/')[2]); if (res.statusCode === 429) res.setHeader('retry-after', '60'); return html('<h1>Error</h1>'); }
    res.statusCode = 404; html('<h1>Not found</h1>');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return { base: `http://127.0.0.1:${server.address().port}`, hits,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await promisify(server.close).call(server);
    } };
}
export function source(extra = {}) {
  return { schema_version: '1', source_id: 'fixture', allowed_hosts: ['127.0.0.1'], allowed_private_addresses: ['127.0.0.1'],
    mode: 'http', extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] },
    limits: { min_interval_ms: 0, http_timeout_ms: 1000, run_timeout_ms: 10000 }, ...extra };
}
