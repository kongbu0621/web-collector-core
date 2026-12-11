import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { collect } from '../dist/index.js';

const server = http.createServer((req, res) => {
  if (req.url === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end('User-agent: *\nAllow: /\n'); }
  else { res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ items: [{ id: 'demo-1', title: '本地测试记录', category: 'example' }] })); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const data_dir = process.env.COLLECTOR_DEMO_DATA_DIR ?? await mkdtemp(join(tmpdir(), 'web-collector-demo-'));
process.stderr.write(`Local data directory: ${data_dir}\n`);
try {
  const source = { schema_version: '1', source_id: 'local-demo', allowed_hosts: ['127.0.0.1'], allowed_private_addresses: ['127.0.0.1'], mode: 'http',
    extraction: { adapter: 'json', records_path: ['items'], fields: { id: ['id'], title: ['title'], category: ['category'] }, required_fields: ['id', 'title'], id_field: 'id' }, limits: { min_interval_ms: 0 } };
  const request = { schema_version: '1', source_id: source.source_id, seed_urls: [`http://127.0.0.1:${server.address().port}/items`] };
  for await (const event of collect(request, { source, data_dir })) {
    if (!process.stdout.write(JSON.stringify(event) + '\n')) await once(process.stdout, 'drain');
    if (event.type === 'run_finished' && event.data.status !== 'success') process.exitCode = 4;
  }
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
