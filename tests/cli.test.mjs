import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fixture, source } from './fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
let site, root;
before(async () => { site = await fixture(); root = await mkdtemp(join(tmpdir(), 'collector-cli-')); });
after(async () => { await site.close(); await rm(root, { recursive: true, force: true }); });
function command(args, { onLine, pause = 0, closePipe = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', pending = '';
    child.stdout.on('data', chunk => {
      stdout += chunk; pending += chunk;
      while (pending.includes('\n')) { const index = pending.indexOf('\n'); const line = pending.slice(0, index); pending = pending.slice(index + 1); if (line) onLine?.(JSON.parse(line), child); }
      if (closePipe) child.stdout.destroy();
      else if (pause) { child.stdout.pause(); setTimeout(() => child.stdout.resume(), pause); }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not terminate')); }, 8000);
    child.on('exit', () => clearTimeout(timeout));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
async function input(paths, config = source()) {
  const suffix = Math.random().toString(16).slice(2);
  const configFile = join(root, 'source-' + suffix + '.json'), requestFile = join(root, 'request-' + suffix + '.json');
  await writeFile(configFile, JSON.stringify(config));
  await writeFile(requestFile, JSON.stringify({ schema_version: '1', source_id: 'fixture', seed_urls: paths.map(path => site.base + path) }));
  return ['collect', '--source', configFile, '--request', requestFile, '--data-dir', root];
}
test('CLI success, strict NDJSON, inspect and doctor', async () => {
  const result = await command(await input(['/ok'])); assert.equal(result.code, 0, result.stderr);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type, 'run_finished');
  assert.ok(events.every(event => event.schema_version === '3'));
  const inspected = await command(['inspect', '--run-id', events[0].run_id, '--data-dir', root]);
  assert.equal(inspected.code, 0); assert.deepEqual(JSON.parse(inspected.stdout), events.at(-1).data);
  const doctor = await command(['doctor', '--data-dir', root]); assert.equal(doctor.code, 0); assert.equal(JSON.parse(doctor.stdout).data_directory.writable, true);
});
test('CLI distinguishes partial=3, failure=4, missing capability/config=2', async () => {
  assert.equal((await command(await input(['/ok', '/invalid']))).code, 3);
  assert.equal((await command(await input(['/invalid']))).code, 4);
  assert.equal((await command(await input(['/ok'], source({ mode: 'stealth' })))).code, 2);
  assert.equal((await command(['doctor', '--source', 'ignored.json'])).code, 2);
  const config = await command(['collect', '--source', 'fixture-secret-does-not-exist']);
  assert.equal(config.code, 2); assert.ok(!config.stdout.includes('fixture-secret')); assert.ok(!config.stderr.includes('fixture-secret'));
});
test('CLI SIGTERM cancels; SIGINT pauses with exit 5 and a resumable result', async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const result = await command(await input(['/ok', '/slow']), { onLine: (event, child) => { if (event.type === 'record_committed') child.kill(signal); } });
    assert.equal(result.code, signal === 'SIGINT' ? 5 : 130, result.stderr);
    const events = result.stdout.trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).data.status, signal === 'SIGINT' ? null : 'cancelled'); assert.equal(events.at(-1).data.resumable, signal === 'SIGINT');
    const disk = await readFile(join(root, events.at(-1).data.output.records), 'utf8'); assert.ok(disk.includes('测试项目'));
  }
});
test('CLI handles slow consumers and a closed output pipe', async () => {
  const result = await command(await input(['/large']), { pause: 50 }); assert.equal(result.code, 0, result.stderr);
  const closed = await command(await input(['/large', '/large?next=1']), { closePipe: true });
  assert.ok([0, 130].includes(closed.code), closed.stderr);
});
test('Python subprocess example consumes the same records and terminal result', { skip: spawnSync('python3', ['--version']).status !== 0 }, async () => {
  const args = await input(['/ok']);
  const nodeResult = await command(args);
  const nodeRecord = nodeResult.stdout.trim().split('\n').map(JSON.parse).find(event => event.type === 'record_committed').data;
  const python = await promisify(execFile)('python3', [fileURLToPath(new URL('../examples/python-consumer.py', import.meta.url)), ...args.slice(1)], { encoding: 'utf8', timeout: 10000 });
  const record = JSON.parse(python.stdout.trim());
  assert.deepEqual(record.payload, nodeRecord.payload); assert.equal(record.record_key, nodeRecord.record_key); assert.equal(record.content_hash, nodeRecord.content_hash);
  assert.equal(JSON.parse(python.stderr.trim()).status, 'success');
});

test('Python can resume the CLI run with a nonzero starting event sequence', async () => {
  const args=await input(['/ok','/slow'],source({limits:{min_interval_ms:0,http_timeout_ms:5000}}));
  const paused=await command(args,{onLine:(e,c)=>{if(e.type==='record_committed')c.kill('SIGINT');}});
  assert.equal(paused.code,5,paused.stderr);
  const id=paused.stdout.trim().split('\n').map(JSON.parse)[0].run_id;
  const result=await promisify(execFile)('python3',[fileURLToPath(new URL('../examples/python-consumer.py',import.meta.url)),'--run-id',id,'--data-dir',root],{encoding:'utf8',timeout:15000});
  const summary=JSON.parse(result.stderr.trim());assert.equal(summary.status,'success');assert.equal(summary.run_id,id);assert.equal(summary.counts.records,2);
});
