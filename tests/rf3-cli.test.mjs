import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRun, resume, exportRun } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const script = `
import { appendFileSync } from 'node:fs';
import { once } from 'node:events';
import { RunStore } from './dist/storage/run-store.js';
import { CollectorError } from './dist/contracts/errors.js';
const { timing, output, fault, signal, trace } = JSON.parse(process.env.RF3_SCENARIO);
const log = message => appendFileSync(trace, message + '\\n');
let notified = false;
async function notify() {
  if (notified) return;
  notified = true;
  const handled = once(process, signal);
  process.kill(process.pid, signal);
  await handled;
  log('signal');
}
const p = RunStore.prototype;
const { snapshot, append, close } = p;
p.snapshot = async function (file, data) {
  await snapshot.call(this, file, data);
  if (timing === 'before' && file === 'state.json' && data.finished_at) await notify();
};
p.append = async function (file, data, ...args) {
  if (data.type === 'run_finished' || data.type === 'run_paused') {
    log('committed');
    if (timing === 'after') await notify();
  }
  return append.call(this, file, data, ...args);
};
p.close = async function () {
  await close.call(this);
  log('closed');
  if (fault) throw new CollectorError('STORAGE_ERROR', 'fixture', 'Injected after store release.');
};
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function (line, ...args) {
  if (typeof line === 'string' && /^\\{/.test(line)) {
    const data = JSON.parse(line);
    if (data.type === 'run_finished' || data.type === 'run_paused') {
      log('output');
      if (output === 'blocked') return false;
      if (output === 'broken') {
        const error = Object.assign(new Error('Broken pipe'), { code: 'EPIPE' });
        this.emit('error', error);
        throw error;
      }
    }
  }
  return write(line, ...args);
};
await import('./dist/cli/index.js');
log('natural');
`;

for (const timing of ['before', 'after']) for (const signal of ['SIGINT', 'SIGTERM'])
for (const output of ['normal', 'blocked', 'broken']) for (const fault of [false, true]) {
  test(['RF3 CLI', timing, signal, output, fault ? 'close-error' : 'clean'].join(' '), async t => {
    const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-cli-'));
    t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
    const config = join(data_dir, 'source.json'), request = join(data_dir, 'request.json'), trace = join(data_dir, 'trace');
    await writeFile(config, JSON.stringify(source({ respect_robots_txt: false })));
    await writeFile(request, JSON.stringify({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] }));
    const args = ['--input-type=module', '-e', script, '--', 'collect', '--source', config, '--request', request, '--data-dir', data_dir];
    const env = { ...process.env, RF3_SCENARIO: JSON.stringify({ timing, signal, output, fault, trace }) };
    const result = await promisify(execFile)(process.execPath, args, { cwd, env, timeout: 20000, encoding: 'utf8' }).catch(e => e);
    assert.ok(!result.killed && !result.signal, 'CLI must finish without test intervention');
    const log = (await readFile(trace, 'utf8')).trim().split('\n');
    assert.deepEqual(log.slice(0, 2), timing === 'before' ? ['signal', 'committed'] : ['committed', 'signal']);
    assert.deepEqual(log.slice(2), output === 'blocked' ? ['output', 'closed'] : ['output', 'closed', 'natural']);
    const expected = timing === 'after' ? 'success' : signal === 'SIGINT' ? null : 'cancelled';
    const code = output !== 'normal' ? 130 : fault ? 4 : expected === 'success' ? 0 : expected === null ? 5 : 130;
    assert.equal(result.code ?? 0, code, result.stderr);
    const events = result.stdout.trim().split('\n').map(JSON.parse);
    const id = events[0].run_id, state = await readRun(id, { data_dir });
    assert.equal(state.status, expected);
    assert.equal(state.resumable, expected === null);
    const endings = events.filter(e => e.type === 'run_finished' || e.type === 'run_paused');
    assert.deepEqual(endings.map(e => e.data), output === 'normal' ? [state] : []);
    const snapshot = await exportRun(id, { data_dir, format: 'json' });
    assert.equal(snapshot.records, 1);
    assert.equal(snapshot.snapshot_seq, state.seq);
    if (state.resumable) {
      let last;
      for await (const event of resume(id, { data_dir })) last = event;
      assert.equal(last.data.status, 'success');
    }
    assert.equal(site.hits.length, 1);
    if (fault) assert.match(result.stderr, /STORAGE_ERROR/);
    else assert.doesNotMatch(result.stderr, /STORAGE_ERROR/);
  });
}
