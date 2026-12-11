import { test } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect } from '../dist/index.js';
import { source } from './fixture.mjs';

test('HTTPS CONNECT preserves TLS verification; self-signed fixture is rejected', async () => {
  const server = https.createServer({ key: await readFile(new URL('./tls/fixture-key.pem', import.meta.url)), cert: await readFile(new URL('./tls/fixture-cert.pem', import.meta.url)) }, (_req, res) => res.end('<h1>Must not be accepted</h1>'));
  const sockets = new Set(); server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-tls-'));
  try {
    const events = [];
    for await (const event of collect({ schema_version: '1', source_id: 'fixture', seed_urls: [`https://127.0.0.1:${server.address().port}/`] }, { source: source({ respect_robots_txt: false }), data_dir })) events.push(event);
    assert.equal(events.find(event => event.type === 'page_result').data.error.code, 'TLS_ERROR');
    assert.ok(!events.some(event => event.type === 'record_committed'));
    assert.equal(events.at(-1).data.status, 'failed');
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); await rm(data_dir, { recursive: true, force: true }); }
});
