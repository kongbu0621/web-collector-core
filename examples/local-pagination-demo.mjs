import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun } from '../dist/index.js';

const server = http.createServer((req, res) => {
  if (req.url === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end('User-agent: *\nAllow: /\n'); return; }
  const page = Number(new URL(req.url, 'http://localhost').searchParams.get('page') || 1);
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<article><h1>本地项目 ${page}</h1></article>${page < 3 ? `<a rel="next" href="?page=${page + 1}">下一页</a>` : ''}`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const data_dir = process.argv[2] ?? await mkdtemp(join(tmpdir(), 'collector-pagination-demo-'));
process.stderr.write(`Local fixture data: ${data_dir}\n`);
try {
  const source = { schema_version: '4', source_id: 'local-pagination-demo', allowed_hosts: ['127.0.0.1'], allowed_private_addresses: ['127.0.0.1'],
    discovery: { next_selector: 'a[rel="next"]' }, limits: { min_interval_ms: 0, max_pages: 10 },
    extraction: { adapter: 'html', item_selector: 'article', fields: { title: { selector: 'h1' } }, required_fields: ['title'] } };
  let summary;
  for await (const event of collect({ schema_version: '4', source_id: source.source_id, seed_urls: [`http://127.0.0.1:${server.address().port}/`] }, { source, data_dir })) {
    process.stdout.write(JSON.stringify(event) + '\n'); if (event.type === 'run_finished') summary = event.data;
  }
  if (summary?.status !== 'success') process.exitCode = 4;
  else for (const format of ['jsonl', 'json', 'csv']) process.stderr.write(JSON.stringify(await exportRun(summary.run_id, { data_dir, format })) + '\n');
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
