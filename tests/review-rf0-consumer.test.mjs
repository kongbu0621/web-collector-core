import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, exportRun, readRun } from '../dist/index.js';
import { source } from './fixture.mjs';

const posix = { skip: process.platform === 'win32' };
async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf0-consumer-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const send = () => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<h1>' + (req.url === '/large' ? 'a'.repeat(1024 * 1024) : req.url) + '</h1>');
    };
    if (req.url === '/wait' && hits.indexOf(req.url) === hits.length - 1) {
      server.emit('waiting');
      setTimeout(send, 400);
    } else send();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: 5000, run_timeout_ms: 20000 } });
  const request = (...paths) => ({ schema_version: '4', source_id: 'fixture', seed_urls: paths.map(path => url + path) });
  async function file(name, value) {
    const path = join(data_dir, name);
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  async function input(req) {
    return ['--source', await file('config', config), '--request', await file('request', req)];
  }
  async function run(args, start) {
    const child = spawn('python3', ['examples/python-consumer.py', '--data-dir', data_dir, ...args],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    const timeout = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 20000);
    let stdout = '', stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    start?.(child);
    child.stdout.on('data', chunk => { stdout += chunk; });
    const [code, signal] = await closed.finally(() => clearTimeout(timeout));
    assert.equal(signal, null, stderr);
    assert.doesNotMatch(stderr, /Traceback|BrokenPipeError|KeyboardInterrupt|Exception ignored/);
    return { code, stdout, stderr };
  }
  return { data_dir, hits, server, config, request, file, input, run };
}

for (const mode of ['collect', 'resume', 'batch']) for (const signal of ['SIGINT', 'SIGTERM'])
for (const target of ['wrapper', 'group']) {
  test(`RF0 Python ${mode} ${target} ${signal} preserves the stored decision`, posix, async t => {
    const { data_dir, hits, server, config, request, file, input, run } = await setup(t);
    const req = request('/first', '/wait');
    let args;
    if (mode === 'resume') {
      const initial = await Array.fromAsync(collect(req, { data_dir, source: config, pause_signal: AbortSignal.abort() }));
      assert.equal(initial.at(-1).type, 'run_paused');
      args = ['--run-id', initial[0].run_id];
    } else if (mode === 'batch') {
      const jobs = ['first', 'second'].map(source_id => ({
        source: { ...config, source_id }, request: { ...request('/wait'), source_id }
      }));
      args = ['--jobs', await file('jobs', { jobs })];
    } else args = await input(req);
    const result = await run(args, child => server.once('waiting', () => {
      if (target === 'group') process.kill(-child.pid, signal);
      else child.kill(signal);
    }));
    const pause = signal === 'SIGINT';
    assert.equal(result.code, pause ? 5 : 130, result.stderr);
    const summary = JSON.parse(result.stderr.trim().split('\n').at(-1));
    const states = mode === 'batch' ? Object.values(summary) : [summary];
    assert.equal(states.length, mode === 'batch' ? 2 : 1);
    for (const state of states) {
      const id = state.run_id;
      assert.equal(state.stop_reason, pause ? 'caller_paused' : 'caller_cancelled');
      assert.equal(state.resumable, pause);
      assert.deepEqual(await readRun(id, { data_dir }), state);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, state.counts.records);
      if (mode !== 'batch') {
        assert.equal(JSON.parse(result.stdout).payload.title, '/first');
        if (pause) {
          const resumed = await run(['--run-id', id]);
          assert.equal(resumed.code, 0, resumed.stderr);
          assert.equal(JSON.parse(resumed.stdout).payload.title, '/wait');
          assert.equal((await readRun(id, { data_dir })).counts.records, 2);
          assert.equal(hits.filter(path => path === '/first').length, 1);
        }
      }
    }
  });
}

for (const mode of ['close', 'slow', 'SIGINT', 'SIGTERM']) {
  test('RF0 Python record delivery ' + mode, posix, async t => {
    const { data_dir, hits, request, input, run } = await setup(t);
    const result = await run(await input(request(mode === 'close' ? '/small' : '/large')), child => {
      if (mode === 'close') child.stdout.destroy();
      else child.stdout.once('data', () => {
        child.stdout.pause();
        if (mode === 'slow') setTimeout(() => child.stdout.resume(), 1250);
        else child.kill(mode);
      });
    });
    assert.equal(result.code, mode === 'slow' ? 0 : 130, result.stderr);
    if (mode === 'slow') {
      assert.equal(JSON.parse(result.stdout).payload.title.length, 1024 * 1024);
      assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).status, 'success');
    } else {
      assert.match(result.stderr, /Record output failed/);
      assert.doesNotMatch(result.stderr, /"lifecycle_state"/);
    }
    const [id] = await readdir(join(data_dir, 'runs'));
    assert.equal((await readRun(id, { data_dir })).counts.records, 1);
    assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    assert.equal(hits.length, 1);
  });
}

for (const mode of ['live', 'unresponsive']) {
  test('RF0 Python record delivery with ' + mode + ' CLI', posix, async t => {
    const { data_dir, config, request, input, run } = await setup(t);
    const req = request('/small');
    const events = await Array.fromAsync(collect(req, { data_dir, source: config }));
    const cli = join(data_dir, 'replay.mjs'), marker = join(data_dir, 'marker');
    await writeFile(cli, `
      import { existsSync, writeFileSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      const marker = ${JSON.stringify(marker)}, live = ${mode === 'live'};
      process.on('SIGTERM', () => writeFileSync(marker, 'terminated'));
      for (const event of ${JSON.stringify(events)}) {
        console.log(JSON.stringify(event));
        if (live && event.type === 'record_committed') {
          // Only send the summary once the caller sees the first row.
          for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(20);
          if (!existsSync(marker)) process.exitCode = 4;
        }
      }
      if (!live) {
        await delay(8500);
        writeFileSync(marker, 'not reaped');
      }
    `);
    const result = await run(['--cli', cli, ...await input(req)], child => {
      if (mode === 'live') child.stdout.once('data', () => writeFileSync(marker, 'received'));
      else child.stdout.destroy();
    });
    assert.equal(result.code, mode === 'live' ? 0 : 130, result.stderr);
    assert.equal(await readFile(marker, 'utf8'), mode === 'live' ? 'received' : 'terminated');
    assert.equal((await readRun(events[0].run_id, { data_dir })).status, 'success');
  });
}
