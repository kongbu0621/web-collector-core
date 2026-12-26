import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import https from 'node:https';
const run = promisify(execFile);
const exec = (file, args) => run(file, args, { timeout: 30000, killSignal: 'SIGKILL' });

async function provision(root) {
  const nss = join(root, 'xdg', 'pki', 'nssdb');
  await mkdir(nss, { recursive: true });
  await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(root,'ca.key'),'-out',join(root,'ca.pem'),'-days','2','-subj','/CN=Collector Temporary Test CA','-addext','basicConstraints=critical,CA:TRUE']);
  await exec('openssl',['req','-newkey','rsa:2048','-nodes','-keyout',join(root,'leaf.key'),'-out',join(root,'leaf.csr'),'-subj','/CN=localhost']);
  await writeFile(join(root,'leaf.ext'),'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:127.0.0.2\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  await exec('openssl',['x509','-req','-in',join(root,'leaf.csr'),'-CA',join(root,'ca.pem'),'-CAkey',join(root,'ca.key'),'-CAcreateserial','-out',join(root,'leaf.pem'),'-days','2','-extfile',join(root,'leaf.ext')]);
  await exec('certutil',['-N','--empty-password','-d','sql:'+nss]);await exec('certutil',['-A','-d','sql:'+nss,'-n','collector-test','-t','C,,','-i',join(root,'ca.pem')]);
  return {
    ca: await readFile(join(root, 'ca.pem'), 'utf8'),
    key: await readFile(join(root, 'leaf.key')),
    cert: await readFile(join(root, 'leaf.pem')),
  };
}

// The cross-host tests change only the IP. Keep the same port on both
// loopback addresses without exposing the fixture on other interfaces.
async function listen(resources, options, handler, host, port) {
  const server = https.createServer(options, handler);
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await once(server.listen(port, host), 'listening');
  resources.defer(async () => {
    const closed = promisify(server.close).call(server);
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  return server.address().port;
}

// Test-only CA, generated afresh. Trust remains scoped to this test process/browser profile.
export async function trustedFixture(prepare = provision) {
  await using resources = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), 'collector-tls-policy-'));
  resources.defer(() => rm(root, { recursive: true, force: true }));
  const { ca, key, cert } = await prepare(root);
  const hits = [], listeners = new Set();
  const handler = (req, res) => {
    hits.push({url:req.url,method:req.method,host:req.headers.host,time:Date.now(),referer:req.headers.referer??null});
    for(const listener of listeners)listener(hits.at(-1));
    const u=new URL(req.url,'https://localhost');const html=body=>{res.setHeader('content-type','text/html');res.end('<link rel="icon" href="data:,">'+body)};
    if(u.pathname==='/robots.txt'){res.setHeader('content-type','text/plain');res.end('User-agent: *\nDisallow: /denied\n');return;}
    if(u.pathname==='/redirect'){res.writeHead(Number(u.searchParams.get('status')||302),{location:u.searchParams.get('to')||'/ok'}).end();return;}
    if(u.pathname==='/secret-redirect'){res.writeHead(302,{location:'/ok?api_key=fixture-secret'}).end();return;}
    if(u.pathname==='/loop'){res.writeHead(302,{location:'/loop?n='+((Number(u.searchParams.get('n'))||0)+1)}).end();return;}
    if(u.pathname==='/page')return html('<h1 id="ready">Page</h1>'+(
      u.searchParams.get('kind')==='frame'?`<iframe ${u.searchParams.has('sandbox')?'sandbox="allow-scripts"':''} src="${u.searchParams.get('to')}"></iframe><script>addEventListener('message',()=>{document.querySelector('h1').textContent='Frame OK';document.querySelector('h1').id='done';if(parent!==window)parent.postMessage('ok','*')})</script>`:
      u.searchParams.get('kind')==='worker'?`<script>const w=new Worker('/worker.js?to='+encodeURIComponent(${JSON.stringify(u.searchParams.get('to')||'/redirect?to=/ok')}));w.onmessage=e=>{document.querySelector('h1').textContent=e.data;document.querySelector('h1').id='done'}</script>`:
      u.searchParams.get('kind')==='script'?`<script src="${u.searchParams.get('to')}"></script>`:
      `<script>fetch(${JSON.stringify(u.searchParams.get('to'))},{method:${JSON.stringify(u.searchParams.get('method')||'GET')},${u.searchParams.get('method')==='POST'?"body:'query=fixture',":''}}).then(r=>r.text()).then(t=>{document.querySelector('h1').textContent=t;document.querySelector('h1').id='done'})</script>`));
    if(u.pathname==='/worker.js'){res.setHeader('content-type','application/javascript');res.end(`fetch(${JSON.stringify(u.searchParams.get('to'))}).then(r=>r.text()).then(t=>postMessage(t.includes('OK')?'Worker OK':'wrong'))`);return;}
    if(u.pathname==='/ok')return html('<h1 id="done">OK</h1><script>try{localStorage.setItem("tls-frame","saved")}catch{}if(parent!==window)parent.postMessage("ok","*")</script>');
    if(u.pathname==='/read-frame-state')return html('<h1 id="done"></h1><script>document.querySelector("h1").textContent=localStorage.getItem("tls-frame")||"missing"</script>');
    if(u.pathname==='/denied')return html('<h1>Must not be reached</h1>');
    if(u.pathname==='/post-ok'){let body='';req.on('data',c=>body+=c);req.on('end',()=>{res.setHeader('content-type','text/plain');res.end(req.method==='POST'&&body==='query=fixture'?'POST OK':'Wrong method/body')});return;}
    res.statusCode=404;html('<h1>Missing</h1>');
  };
  const port = await listen(resources, { key, cert }, handler, '127.0.0.1', 0);
  await listen(resources, { key, cert }, handler, '127.0.0.2', port);
  const prior = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, SSL_CERT_FILE: process.env.SSL_CERT_FILE };
  // Chromium can prefer the caller's existing ~/.pki/nssdb over XDG.
  // Keep the fixture trust store and temporary profile together.
  if (process.platform === 'linux') prior.HOME = process.env.HOME;
  resources.defer(() => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  if (process.platform === 'linux') process.env.HOME = root;
  process.env.XDG_DATA_HOME = join(root, 'xdg');
  process.env.SSL_CERT_FILE = join(root, 'ca.pem');
  const lifetime = resources.move();
  let closing;
  return { root, ca, base: 'https://127.0.0.1:' + port, hits, listeners,
    close: () => closing ??= lifetime.disposeAsync() };
}
