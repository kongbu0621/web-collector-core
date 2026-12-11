import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { collect } from '../dist/index.js';

const manifest = process.argv[2];
if (!manifest || !isAbsolute(manifest)) throw new Error('Pass the absolute path to the explicitly installed browser manifest.');
const server = http.createServer((req, res) => {
  if (req.url === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end('User-agent: *\nAllow: /\n'); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<div id="app"></div><script>document.querySelector("#app").innerHTML = navigator.webdriver ? `<div id="challenge-form">Local test: automation detected</div>` : `<h1>本地 Camoufox 动态采集成功</h1>`</script>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const data_dir = await mkdtemp(join(tmpdir(), 'collector-browser-demo-'));
process.stderr.write(`Local demo only; not an internet anti-bot benchmark. Data: ${data_dir}\n`);
try {
  const source = { schema_version: '2', source_id: 'local-browser-demo', mode: 'auto',
    allowed_hosts: ['127.0.0.1'], allowed_private_addresses: ['127.0.0.1'],
    limits: { min_interval_ms: 0, challenge_wait_ms: 150, max_attempts_per_request: 3 },
    extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] } };
  for await (const event of collect({ schema_version: '2', source_id: source.source_id,
    seed_urls: [`http://127.0.0.1:${server.address().port}/demo`] }, { source, data_dir, browser_manifest: manifest })) {
    process.stdout.write(JSON.stringify(event) + '\n');
    if (event.type === 'run_finished') process.exitCode = event.data.status === 'success' ? 0 : 4;
  }
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
