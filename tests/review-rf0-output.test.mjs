import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportRun, readRun, resume } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const script = `
import { appendFileSync } from 'node:fs';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { RunStore } from './dist/storage/run-store.js';
import { CollectorError } from './dist/contracts/errors.js';
const { timing, signal, mode, fault, trace } = JSON.parse(process.env.RF0_OUTPUT);
const log = s => appendFileSync(trace, s + '\\n');
let notified = false;
const notify = async () => {
  if (notified) return;
  notified = true;
  const handled = once(process, signal);
  process.kill(process.pid, signal);
  await handled;
  log('signal');
};
const p = RunStore.prototype;
const { snapshot, close } = p;
p.snapshot = async function (file, data) {
  await snapshot.call(this, file, data);
  if (timing === 'before' && file === 'state.json' && data.finished_at) await notify();
};
const out = process.stdout;
const listeners = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM'),
  process.stdout.listenerCount('error'), process.stdout.listenerCount('drain')];
let finish;
const buffer = new Writable({
  highWaterMark: 1024 * 1024,
  write(chunk, encoding, done) {
    const event = JSON.parse(chunk);
    if (!['run_finished', 'run_paused'].includes(event.type)) {
      out.write(chunk, done);
      return;
    }
    log('terminal');
    finish = async () => {
      if (timing === 'after') await notify();
      if (mode === 'repeat') {
        process.kill(process.pid, signal);
        await delay(50);
        log('repeated');
      }
      if (mode === 'stall') {
        // Stand in for an active pipe handle. Success here means the CLI hung.
        setTimeout(() => { log('watchdog'); done(); }, 3500);
      } else if (mode === 'broken') {
        done(Object.assign(new Error('private-pipe-detail'), { code: 'EPIPE' }));
      } else {
        await delay(50);
        out.write(chunk, done);
      }
    };
  }
});
const write = buffer.write.bind(buffer);
buffer.write = (...args) => {
  const accepted = write(...args);
  if (!accepted) throw new Error('unexpected drain');
  return accepted;
};
Object.defineProperty(process, 'stdout', { value: buffer });
const initial = listeners();
p.close = async function () {
  await close.call(this);
  log('closed');
  // Do not settle the accepted terminal write until storage has closed.
  setImmediate(finish);
  if (fault) throw new CollectorError('STORAGE_ERROR', 'fixture', 'After close.');
};
await import('./dist/cli/index.js');
if (String(listeners()) !== String(initial)) throw new Error('listener leak');
log('returned');
`;

async function cli(code, args, options = {}) {
  return promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, '--', ...args],
    { cwd, timeout: 15000, killSignal: 'SIGKILL', ...options }).catch(error => error);
}

for (const signal of ['SIGINT', 'SIGTERM']) for (const timing of ['before', 'after']) {
  for (const scenario of ['flow', 'broken', 'broken-close', 'stall', 'repeat']) {
    if (scenario === 'repeat' && timing === 'after') continue;
    test(`RF0 accepted terminal write ${timing} ${signal} ${scenario}`, async t => {
      const data_dir = await mkdtemp(join(tmpdir(), 'rf0-output-'));
      t.after(() => rm(data_dir, { recursive: true, force: true }));
      const site = await fixture();
      t.after(() => site.close());
      const config = join(data_dir, 'source.json'), request = join(data_dir, 'request.json'), trace = join(data_dir, 'trace');
      await writeFile(config, JSON.stringify(source({ respect_robots_txt: false })));
      await writeFile(request, JSON.stringify({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] }));
      const mode = scenario.split('-')[0], fault = scenario === 'broken-close';
      const result = await cli(script, ['collect', '--source', config, '--request', request, '--data-dir', data_dir],
        { env: { ...process.env, RF0_OUTPUT: JSON.stringify({ timing, signal, mode, fault, trace }) } });
      assert.ok(!result.killed && !result.signal, result.signal ?? result.stderr);
      const log = (await readFile(trace, 'utf8')).trim().split('\n');
      const order = timing === 'before' ? ['signal', 'terminal', 'closed'] : ['terminal', 'closed', 'signal'];
      if (mode === 'repeat') order.push('repeated');
      if (mode !== 'stall') order.push('returned');
      assert.deepEqual(log, order, result.stderr);
      assert.doesNotMatch(result.stderr, /private-pipe-detail/);
      assert.equal(result.stderr.includes('STORAGE_ERROR'), fault);
      const events = result.stdout.trim().split('\n').map(JSON.parse);
      const id = events[0].run_id, state = await readRun(id, { data_dir });
      const expected = timing === 'after' ? 'success' : signal === 'SIGINT' ? null : 'cancelled';
      assert.equal(state.status, expected);
      const delivered = mode === 'flow' || mode === 'repeat';
      assert.deepEqual(events.filter(e => ['run_paused', 'run_finished'].includes(e.type)).map(e => e.data), delivered ? [state] : []);
      const exported = await exportRun(id, { data_dir, format: 'json' });
      assert.equal(exported.records, 1);
      assert.equal(exported.snapshot_seq, state.seq);
      assert.equal(state.resumable, expected === null);
      if (state.resumable) {
        const replay = await Array.fromAsync(resume(id, { data_dir }));
        assert.equal(replay.at(-1).data.status, 'success');
        assert.equal(replay.filter(e => e.type === 'record_committed').length, 0);
      }
      assert.equal(site.hits.length, 1);
      assert.equal(result.code ?? 0, !delivered || expected === 'cancelled' ? 130 : expected === null ? 5 : 0, result.stderr);
    });
  }
}

for (const mode of ['slow', 'callback', 'event']) test('RF0 accepted validate write ' + mode, async () => {
  const result = await cli(`
    const out = process.stdout, write = out.write.bind(out);
    const mode = ${JSON.stringify(mode)};
    out.write = (data, cb) => {
      setTimeout(() => {
        if (mode === 'slow') return write(data, cb);
        const error = Object.assign(new Error('private-pipe-detail'), { code: 'EPIPE' });
        if (mode === 'event') out.emit('error', error);
        cb(mode === 'callback' ? error : null);
      }, mode === 'slow' ? 1250 : 20);
      return true;
    };
    await import('./dist/cli/index.js');
    console.error('returned');
  `, ['validate', '--source', 'examples/source.json']);
  assert.equal(result.stderr.trim(), 'returned');
  assert.equal(result.code ?? 0, mode === 'slow' ? 0 : 130);
  if (mode === 'slow') assert.equal(JSON.parse(result.stdout).valid, true);
  else assert.equal(result.stdout, '');
});
