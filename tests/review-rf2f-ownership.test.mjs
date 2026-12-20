import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import fs from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile, link, utimes } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { collect, CollectorError, executeCleanup, exportRun, planCleanup, readRun, resume } from '../dist/index.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { inventory, writeReceipt } from '../dist/storage/cleanup-files.js';
import { fixture, source } from './fixture.mjs';

const linux = { skip: process.platform !== 'linux' };

// The first successful reservation belongs to the run even if constructing
// one of the timers fails. Exercise fractional settlement and late callbacks
// without relying on the speed of the test machine.
for (const fault of ['deadline', 'tick', 'tick+clear', 'clear-tick', 'clear-deadline', 'clear-both', 'none']) {
  for (const storage of [false, true]) {
    test('RF2f budget / unit / ' + fault + ' / storage=' + storage, t => {
      const writes = [], cleared = [], disposed = [], timers = new Map();
      let now = 0, budget;
      const fail = () => { throw Error('private-detail'); };
      const arm = (name, fn) => {
        if (fault.split('+')[0] === name) fail();
        const timer = { name, fn, [Symbol.dispose]() { disposed.push(name); } };
        timers.set(name, timer);
        return timer;
      };
      const clear = handle => {
        cleared.push(handle.name);
        if (['tick+clear', 'clear-both', 'clear-' + handle.name].includes(fault)) fail();
      };
      t.mock.method(TimeBudget.prototype, 'elapsed', () => 123 + now);
      t.mock.method(globalThis, 'setTimeout', fn => arm('deadline', fn));
      t.mock.method(globalThis, 'setInterval', fn => arm('tick', fn));
      t.mock.method(globalThis, 'clearInterval', clear);
      t.mock.method(globalThis, 'clearTimeout', clear);
      const store = { elapsed: 123, setElapsed(value, expired = false) {
        writes.push([value, expired]);
        now = 5.25;
        if (storage && writes.length === 2) throw new CollectorError('STORAGE_ERROR', 'settlement', 'Write failed.');
      } };
      try {
        let failure;
        try {
          budget = new TimeBudget(store, 1000);
          budget.finish();
        } catch (error) { failure = error; }
        budget?.finish();
        for (const { fn } of timers.values()) fn();
        assert.deepEqual(writes, [[1000, false], [129, false]]);
        assert.deepEqual(cleared, [...timers.keys()].reverse());
        assert.deepEqual(disposed, cleared.filter(name => ['tick+clear', 'clear-both', 'clear-' + name].includes(fault)));
        if (budget) assert.equal(budget.control.signal.aborted, false);
        if (storage) assert.equal(failure?.code, 'STORAGE_ERROR');
        else assert.equal(Boolean(failure), fault !== 'none');
      } finally { t.mock.restoreAll(); }
    });
  }
}

for (const offset of [-0.01, 0, 0.01]) {
  test('RF2f budget / deadline boundary on setup failure / ' + offset, t => {
    const writes = [];
    let elapsed = 240;
    t.mock.method(TimeBudget.prototype, 'elapsed', () => elapsed);
    t.mock.method(globalThis, 'setInterval', () => { elapsed = 1000 + offset; throw Error('private-detail'); });
    assert.throws(() => new TimeBudget({ elapsed: 240, setElapsed: (...args) => writes.push(args) }, 1000));
    assert.deepEqual(writes, [[1000], [1000, offset >= 0]]);
  });
}

for (const start of ['collect', 'resume']) {
  for (const [fault, stop] of [
    ['deadline', 'pause'], ['tick', 'pause'], ['tick', 'cancel'], ['tick', 'none'],
    ['clear-tick', 'pause'], ['clear-deadline', 'pause'], ['clear-both', 'pause'],
    ['tick+clear', 'pause'], ['tick+storage', 'pause'], ['clear-both+storage', 'pause'],
  ]) {
    test('RF2f budget / ' + start + ' / ' + fault + ' / ' + stop, async t => {
      const data_dir = await mkdtemp(join(tmpdir(), 'rf2f-timing-'));
      t.after(() => rm(data_dir, { recursive: true, force: true }));
      const site = await fixture();
      t.after(() => site.close());
      const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
      const config = source({ respect_robots_txt: false, limits: { run_timeout_ms: 30000, min_interval_ms: 0 } });
      const initial = start === 'resume' ? await Array.fromAsync(collect(request,
        { source: config, data_dir, pause_signal: AbortSignal.abort() })) : [];
      const pause = new AbortController(), cancel = new AbortController();
      const options = { data_dir, signal: cancel.signal, pause_signal: pause.signal };
      const events = [], writes = [], cleared = [];
      const { setElapsed } = RunStore.prototype;
      const { setTimeout, setInterval, clearTimeout, clearInterval } = globalThis;
      let deadline, tick, failure;
      const fail = () => { throw Error('private-detail'); };
      const interrupt = () => {
        if (stop === 'pause') pause.abort();
        if (stop === 'cancel') cancel.abort();
      };
      t.mock.method(TimeBudget.prototype, 'elapsed', function () { return this.base + (writes.length ? 25.1 : 20.1); });
      t.mock.method(RunStore.prototype, 'setElapsed', function (ms, expired = false) {
        writes.push([ms, expired]);
        if (writes.length === 2 && fault.endsWith('+storage'))
          throw new CollectorError('STORAGE_ERROR', 'settlement', 'Write failed.');
        setElapsed.call(this, ms, expired);
      });
      // Restrict injection to the two timers following the first reservation.
      t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        if (ms !== Math.ceil(config.limits.run_timeout_ms - 25.1) || !writes.length || deadline)
          return setTimeout(fn, ms, ...args);
        if (fault === 'deadline') { interrupt(); fail(); }
        return deadline = setTimeout(fn, ms, ...args);
      });
      t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
        if (!deadline || ms !== 200 || tick) return setInterval(fn, ms, ...args);
        interrupt();
        if (fault.startsWith('tick')) fail();
        return tick = setInterval(fn, ms, ...args);
      });
      t.mock.method(globalThis, 'clearInterval', handle => {
        if (tick && handle === tick) {
          cleared.push('tick');
          if (fault === 'clear-tick' || fault.startsWith('clear-both')) fail();
        }
        clearInterval(handle);
      });
      t.mock.method(globalThis, 'clearTimeout', handle => {
        if (deadline && handle === deadline) {
          cleared.push('deadline');
          if (fault === 'clear-deadline' || fault === 'tick+clear' || fault.startsWith('clear-both')) fail();
        }
        clearTimeout(handle);
      });
      try {
        const stream = initial.length ? resume(initial[0].run_id, options) : collect(request, { ...options, source: config });
        for await (const e of stream) events.push(e);
      } catch (error) { failure = error; }
      finally {
        t.mock.restoreAll();
        clearInterval(tick);
        clearTimeout(deadline);
      }
      const id = events[0].run_id, state = await readRun(id, { data_dir });
      assert.deepEqual(writes, [[1020.1, false], [26, false]]);
      assert.deepEqual(cleared, fault === 'deadline' ? [] : fault.startsWith('tick') ? ['deadline'] : ['tick', 'deadline']);
      assert.equal(state.elapsed_ms, fault.endsWith('+storage') ? 1021 : 26);
      assert.equal(site.hits.length, 0);
      assert.equal(state.counts.attempts, 0);
      assert.doesNotMatch(JSON.stringify([events, failure, failure?.cause?.errors]), /private-detail/);
      if (fault.includes('clear') || fault.endsWith('+storage')) {
        assert.equal(failure?.code, fault.endsWith('+storage') ? 'STORAGE_ERROR' : 'INTERNAL_ERROR');
        if (fault.endsWith('+storage')) assert.equal(failure.stage, 'settlement');
        assert.equal(events.length, 1);
        assert.equal(state.lifecycle_state, 'running');
      } else {
        assert.equal(failure, undefined);
        assert.deepEqual(events.at(-1).data, state);
        assert.equal(state.stop_reason, { pause: 'caller_paused', cancel: 'caller_cancelled', none: 'INTERNAL_ERROR' }[stop]);
        if (stop !== 'pause') return;
      }
      const retry = await Array.fromAsync(resume(id, { data_dir }));
      assert.equal(retry[0].data.elapsed_ms, state.elapsed_ms);
      assert.equal(retry.at(-1).data.status, 'success');
      assert.equal(site.hits.length, 1);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, 1);
    });
  }
}

async function cli(script, args, scenario) {
  const result = await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, '--', ...args], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 15000, killSignal: 'SIGKILL',
      env: { ...process.env, RF2F_CASE: JSON.stringify(scenario) },
    }).catch(error => error);
  assert.ok(!result.killed && !result.signal, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-detail/);
  return result;
}

const sinkScript = `
import { Writable } from 'node:stream';
const { mode, small } = JSON.parse(process.env.RF2F_CASE);
const original = process.stdout;
const events = ['close', 'finish', 'drain', 'error'];
const host = () => {};
let attempts = 0, delivered = 0, timer;
const sink = new Writable({
  highWaterMark: small ? 1048576 : 1, autoDestroy: mode !== 'finish',
  write(chunk, encoding, done) {
    if (mode === 'throw') throw Object.assign(Error('private-detail'), { code: 'EPIPE' });
    setImmediate(() => {
      if (mode === 'close') return this.destroy();
      if (mode === 'finish' || mode === 'end') this.end();
      delivered++;
      done();
    });
  }
});
const write = sink.write.bind(sink);
sink.write = (...args) => {
  attempts++;
  timer ??= setTimeout(() => process.exit(88), 1000);
  if (mode === 'sync') throw Object.assign(Error('private-detail'), { code: 'EPIPE' });
  return write(...args);
};
for (const e of events) sink.on(e, host);
Object.defineProperty(process, 'stdout', { value: sink });
const audit = () => events.map(e => [sink.listenerCount(e), sink.listeners(e).includes(host)]);
const before = audit();
await import('./dist/cli/index.js');
clearTimeout(timer);
original.write(JSON.stringify({ attempts, delivered, before, after: audit() }));
`;

for (const cmd of ['validate', 'invalid']) for (const small of [false, true]) {
  for (const mode of ['flow', 'finish', 'end', 'close', 'throw', 'sync']) {
    test('RF2f CLI stream / ' + cmd + ' / ' + mode + ' / small=' + small, async () => {
      const args = cmd === 'validate' ? [cmd, '--source', 'examples/source.json'] : [cmd];
      const p = await cli(sinkScript, args, { mode, small });
      const delivered = ['flow', 'finish', 'end'].includes(mode);
      assert.equal(p.code ?? 0, delivered ? cmd === 'validate' ? 0 : 2 : 130, p.stderr);
      const audit = JSON.parse(p.stdout);
      assert.equal(audit.attempts, 1);
      assert.equal(audit.delivered, Number(delivered));
      assert.deepEqual(audit.after, audit.before);
    });
  }
}

const diagnosticScript = `
import { Writable } from 'node:stream';
const { mode, kind } = JSON.parse(process.env.RF2F_CASE);
const original = process.stderr;
const fault = () => Object.assign(Error('private-detail'), { code: 'EPIPE' });
let attempts = 0, line = '';
const sink = new Writable({
  highWaterMark: 1,
  write(chunk, encoding, done) {
    if (mode === 'throw') throw fault();
    if (mode === 'blocked') return;
    setImmediate(() => {
      if (mode === 'close') return this.destroy();
      if (mode === 'error') return done(fault());
      line += chunk;
      done();
    });
  }
});
const write = sink.write.bind(sink);
sink.write = (...args) => {
  attempts++;
  if (mode === 'late') {
    const error = fault();
    if (typeof args.at(-1) === 'function') args.at(-1)(error);
    process.nextTick(() => sink.emit('error', error));
    return false;
  }
  return write(...args);
};
if (mode === 'ended') sink.end();
const host = () => {};
const events = ['error', 'finish', 'close', 'drain'];
for (const event of events.slice(1)) sink.on(event, host);
if (mode === 'flow') sink.on('error', host);
if (mode === 'setup') {
  const on = sink.on.bind(sink);
  sink.on = (...args) => { on(...args); throw fault(); };
}
Object.defineProperty(process, 'stderr', { value: sink });
if (kind === 'output') process.stdout.write = () => { throw fault(); };
if (kind === 'release') {
  const off = process.off.bind(process);
  process.off = (event, fn) => {
    const value = off(event, fn);
    if (event === 'SIGINT') throw fault();
    return value;
  };
}
if (kind === 'warning') {
  const { TimeBudget } = await import('./dist/core/time-budget.js');
  const { CollectorError } = await import('./dist/index.js');
  const { finish } = TimeBudget.prototype;
  TimeBudget.prototype.finish = function () {
    finish.call(this);
    this.store.setElapsed(this.limit);
    this.control.abort(new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Deadline reached'));
  };
}
const audit = () => events.map(e => [sink.listenerCount(e), sink.listeners(e).includes(host)]);
const before = audit();
await import('./dist/cli/index.js');
original.write(JSON.stringify({ attempts, line, before, after: audit() }));
`;

function checkDiagnostic(p, mode, code) {
  if (mode === 'blocked') return assert.equal(p.stderr, '');
  const audit = JSON.parse(p.stderr);
  assert.equal(audit.attempts, Number(!['ended', 'setup'].includes(mode)));
  assert.deepEqual(audit.after, audit.before);
  if (mode === 'flow') assert.match(audit.line, new RegExp('^' + code + ': [^\\n]+\\n$'));
  else assert.equal(audit.line, '');
}

for (const [kind, status, code] of [
  ['config', 2, 'CONFIG_INVALID'], ['storage', 4, 'STORAGE_ERROR'],
  ['release', 4, 'INTERNAL_ERROR'], ['output', 130, 'CANCELLED'],
]) {
  for (const mode of ['flow', 'error', 'throw', 'late', 'close', 'ended', 'setup', 'blocked']) {
    test('RF2f diagnostics / ' + kind + ' / ' + mode, async () => {
      const args = kind === 'config' ? ['invalid'] : kind === 'storage'
        ? ['cleanup', '--dry-run', '--data-dir', join(tmpdir(), randomUUID())]
        : ['validate', '--source', 'examples/source.json'];
      const p = await cli(diagnosticScript, args, { mode, kind });
      assert.equal(p.code, status, p.stderr);
      if (kind === 'output') assert.equal(p.stdout, '');
      else if (kind === 'release') assert.equal(JSON.parse(p.stdout).valid, true);
      else assert.equal(JSON.parse(p.stdout).error.code, code);
      checkDiagnostic(p, mode, code);
    });
  }
}

for (const mode of ['flow', 'error', 'throw', 'late', 'close', 'blocked']) {
  test('RF2f diagnostics / warning / ' + mode, async t => {
    const data_dir = await mkdtemp(join(tmpdir(), 'rf2f-warning-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const site = await fixture();
    t.after(() => site.close());
    const config = join(data_dir, 'source.json'), request = join(data_dir, 'request.json');
    await writeFile(config, JSON.stringify(source({ respect_robots_txt: false,
      limits: { min_interval_ms: 0, run_timeout_ms: 30000 } })));
    await writeFile(request, JSON.stringify({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] }));
    const p = await cli(diagnosticScript, ['collect', '--source', config, '--request', request, '--data-dir', data_dir],
      { mode, kind: 'warning' });
    assert.equal(p.code, 3, p.stderr);
    const rows = p.stdout.trim().split('\n').map(s => JSON.parse(s));
    assert.deepEqual(rows.slice(-2).map(row => row.type), ['warning', 'run_finished']);
    const { run_id, data } = rows.at(-1);
    assert.deepEqual(data.errors, { BUDGET_EXCEEDED: 1 });
    assert.equal(data.stop_reason, 'run_timeout');
    assert.deepEqual(await readRun(run_id, { data_dir }), data);
    assert.equal((await exportRun(run_id, { data_dir, format: 'json' })).records, 1);
    assert.equal(site.hits.length, 1);
    checkDiagnostic(p, mode, 'BUDGET_EXCEEDED');
  });
}

const inputScript = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const { path, fault } = JSON.parse(process.env.RF2F_CASE);
const open = fs.promises.open;
let opens = 0, closes = 0;
fs.promises.open = async (...args) => {
  const file = await open(...args);
  if (String(args[0]) !== path) return file;
  opens++;
  const close = file.close.bind(file);
  if (fault !== 'close') file.read = async () => { throw Error('private-detail'); };
  file.close = async () => {
    closes++;
    await close();
    if (fault !== 'read') throw Error('private-detail');
  };
  return file;
};
syncBuiltinESMExports();
await import('./dist/cli/index.js');
console.error(JSON.stringify({ opens, closes }));
`;

for (const kind of ['source', 'request', 'jobs', 'target', 'adapters', 'module', 'lock', 'browser', 'doctor']) {
  for (const fault of ['read', 'close', 'both']) {
    test('RF2f CLI input / ' + kind + ' / ' + fault, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'rf2f-input-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const data = join(dir, 'data'), config = join(dir, 'source.json'), request = join(dir, 'request.json');
      const module = join(dir, 'example.mjs'), adapters = join(dir, 'adapters.json'), manifest = join(dir, 'browser.json');
      await writeFile(config, JSON.stringify(source({ mode: kind === 'browser' ? 'browser' : 'http' })));
      await writeFile(request, JSON.stringify({ schema_version: '4', source_id: 'fixture', seed_urls: ['http://127.0.0.1:1/'] }));
      const code = 'export default {};';
      await writeFile(module, code);
      await writeFile(adapters, JSON.stringify({ schema_version: '1', adapters: [{
        id: 'example', version: '1', module: 'example.mjs', sha256: createHash('sha256').update(code).digest('hex'),
      }] }));
      await writeFile(manifest, JSON.stringify({ schema_version: '1' }));
      const inputs = ['--source', config, '--request', request], location = ['--data-dir', data];
      const paths = { source: config, request, jobs: request, target: request, adapters, module,
        lock: new URL('../browsers.lock.json', import.meta.url).href, browser: manifest, doctor: manifest };
      const args = {
        jobs: ['batch', ...location, '--jobs', request],
        target: ['prune', ...location, '--target', request, '--dry-run'],
        browser: ['collect', ...inputs, ...location, '--browser-manifest', manifest],
        lock: ['collect', ...inputs, ...location],
        doctor: ['doctor', '--browser-manifest', manifest],
      }[kind] ?? ['validate', ...inputs, '--adapters', adapters];
      const p = await cli(inputScript, args, { path: paths[kind], fault });
      assert.deepEqual(JSON.parse(p.stderr.trim().split('\n').at(-1)), { opens: 1, closes: 1 });
      await assert.rejects(lstat(data), { code: 'ENOENT' });
      const result = JSON.parse(p.stdout);
      if (kind === 'doctor') {
        assert.equal(p.code, 2);
        for (const backend of ['chromium', 'camoufox'])
          assert.equal(result.backends[backend].reason.includes('cleanup failed'), fault !== 'read');
      } else {
        const invalid = ['browser', 'lock'].includes(kind) ? 'CAPABILITY_UNAVAILABLE' : 'CONFIG_INVALID';
        assert.equal(result.error.code, fault === 'read' ? invalid : 'STORAGE_ERROR');
        assert.equal(p.code, fault === 'read' ? 2 : 4);
        if (fault !== 'read') assert.equal(result.error.stage, 'storage');
      }
    });
  }
}

async function intercept(name, wrap, task) {
  const original = fs.promises[name];
  fs.promises[name] = wrap(original);
  syncBuiltinESMExports();
  try { return await task(); }
  finally { fs.promises[name] = original; syncBuiltinESMExports(); }
}

async function setup(t, exported = true, paused = false) {
  const root = await mkdtemp(join(tmpdir(), 'rf2f-writer-')), site = await fixture();
  t.after(async () => { await site.close(); await rm(root, { recursive: true, force: true }); });
  const events = await Array.fromAsync(collect({
    schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'],
  }, { data_dir: root, source: source({ respect_robots_txt: false }), ...(paused ? { pause_signal: AbortSignal.abort() } : {}) }));
  assert.equal(events.at(-1).type, paused ? 'run_paused' : 'run_finished');
  if (!paused) assert.equal(events.at(-1).data.status, 'success');
  const id = events[0].run_id, options = { data_dir: root, run_ids: [id], retain_days: 0 };
  if (exported) await exportRun(id, { data_dir: root, format: 'json' });
  const original = join(root, 'runs', id), folder = join(root, 'cleanup', id);
  const run = join(folder, 'run'), writer = join(run, 'writer.sqlite'), saved = join(root, 'saved.sqlite');
  const path = join(folder, 'receipt.json');
  const receipt = async () => JSON.parse(await readFile(path, 'utf8'));
  const apply = () => executeCleanup(options);
  return { root, id, original, folder, run, writer, saved, path, receipt, apply, options };
}

function unlocked(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=0'); db.prepare('PRAGMA schema_version').get(); }
  finally { db.close(); }
}

function pending(result) {
  assert.equal(result.status, 'partial');
  assert.equal(result.totals.pending, 1);
  assert.equal(result.totals.deleted_runs, 0);
  assert.equal(result.totals.deleted_files, 0);
}

// A directory in a run, including its scheduler tree or exports, has the
// same release contract as the root directory. No receipt exists at this cut.
for (const step of ['preview', 'apply scan', 'recheck']) {
  for (const area of ['run', 'scheduler', 'exports']) {
    for (const fault of ['open', 'read', 'close', 'read and close', 'cancel and close']) {
      test('RF2f inventory / ' + step + ' / ' + area + ' / ' + fault, linux, async t => {
        const row = await setup(t);
        const outputs = join(row.root, 'exports', row.id);
        const target = { run: row.original, scheduler: join(row.original, 'crawlee'), exports: outputs }[area];
        const controller = new AbortController(), options = { ...row.options, signal: controller.signal };
        const snapshot = async () => [await readdir(row.original, { recursive: true }), await readdir(outputs),
          await readFile(join(row.original, 'run.sqlite')), await readFile(join(outputs, (await readdir(outputs))[0]))];
        const before = await snapshot(), at = step === 'recheck' ? 2 : 1;
        let opens = 0, closes = 0;
        const fail = () => { throw new Error('private-detail'); };
        const task = intercept('opendir', open => async path => {
          if (path !== target || ++opens !== at) return open(path);
          if (fault === 'open') fail();
          const dir = await open(path), close = dir.close.bind(dir);
          if (fault.startsWith('read')) dir.read = async () => fail();
          dir.close = async () => {
            closes++;
            await close();
            if (fault === 'cancel and close') controller.abort();
            if (fault.endsWith('close')) fail();
          };
          return dir;
        }, () => step === 'preview' ? planCleanup(options) : executeCleanup(options));
        if (fault.endsWith('close') && step !== 'recheck') {
          await assert.rejects(task, error => {
            assert.equal(error.code, 'STORAGE_ERROR');
            assert.equal(error.cause.errors.length, fault === 'read and close' ? 2 : 1);
            assert.doesNotMatch(JSON.stringify(error.cause.errors), /private-detail/);
            return true;
          });
        } else {
          const report = await task, entry = report.entries.find(e => e.run_id === row.id);
          assert.equal(report.scan_complete, step === 'recheck');
          assert.equal(entry.reason, fault.endsWith('close') ? 'storage_error' : 'unreadable');
          if (step === 'preview') assert.equal(entry.decision, 'protected');
          else {
            assert.equal(report.status, 'partial');
            assert.equal(entry.outcome, step === 'recheck' ? 'failed' : 'protected');
            assert.equal(entry.receipt_path, null);
            assert.equal(report.totals.deleted_runs, 0);
          }
          assert.doesNotMatch(JSON.stringify(report), /private-detail/);
        }
        assert.equal(opens, at);
        assert.equal(closes, Number(fault !== 'open'));
        assert.deepEqual(await snapshot(), before);
        await assert.rejects(lstat(row.folder), { code: 'ENOENT' });
        unlocked(join(row.root, 'maintenance.sqlite'));
        unlocked(join(row.original, 'writer.sqlite'));
        assert.equal((await readRun(row.id, { data_dir: row.root })).status, 'success');
        assert.equal((await row.apply()).totals.deleted_runs, 1);
        assert.equal((await row.apply()).totals.deleted_runs, 0);
      });
    }
  }
}

for (const fault of ['read', 'close']) {
  test('RF2f inventory / peer / ' + fault, linux, async t => {
    const row = await setup(t, false), other = await setup(t, false);
    const peer = join(row.root, 'runs', other.id);
    await rename(other.original, peer);
    const options = { data_dir: row.root, retain_days: 0 };
    const failure = async () => { throw Error('private-detail'); };
    const task = intercept('opendir', open => async path => {
      const dir = await open(path);
      if (path === row.original) {
        if (fault === 'read') dir.read = failure;
        else {
          const close = dir.close.bind(dir);
          dir.close = async () => { await close(); await failure(); };
        }
      }
      return dir;
    }, () => executeCleanup(options));
    if (fault === 'close') await assert.rejects(task, { code: 'STORAGE_ERROR' });
    else {
      const report = await task;
      assert.equal(report.scan_complete, false);
      assert.equal(report.status, 'partial');
      assert.equal(report.totals.deleted_runs, 0);
      assert.equal(report.entries.find(e => e.run_id === other.id).reason, 'unreadable');
    }
    for (const id of [row.id, other.id]) {
      assert.equal((await readRun(id, { data_dir: row.root })).status, 'success');
      await assert.rejects(lstat(join(row.root, 'cleanup', id)), { code: 'ENOENT' });
    }
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 2);
  });
}

async function interrupt(row, afterWriter = false) {
  let stopped = false;
  const result = await intercept('unlink', remove => async path => {
    const stop = afterWriter ? path === row.writer : path.startsWith(row.run + sep);
    if (!stop || afterWriter) await remove(path);
    if (stop) { stopped = true; throw new Error('interrupt cleanup'); }
  }, row.apply);
  assert.ok(stopped);
  pending(result);
  assert.equal((await row.receipt()).state, 'deleting');
}

// During recovery, wait for the inventory walk to finish before changing
// a path while the next receipt check is in flight. No timing assumptions.
async function duringChangeCheck(base, path, change, apply) {
  let walked = false, hit = false;
  const result = await intercept('opendir', open => async (...args) => {
    const dir = await open(...args);
    if (args[0] === base) {
      const close = dir.close.bind(dir);
      dir.close = async () => { await close(); walked = true; };
    }
    return dir;
  }, () => intercept('lstat', stat => async (...args) => {
    if (walked && !hit && args[0] === path) { hit = true; await change(); }
    return stat(...args);
  }, apply));
  assert.ok(hit);
  return result;
}

for (const area of ['run', 'scheduler', 'exports']) {
  const changes = ['replace', 'rewrite', 'link', 'mtime', 'directory', 'unchanged'];
  if (area === 'scheduler') changes.push('root', 'ancestor');
  for (const change of changes) {
    test('RF2f final path / removal / ' + area + ' / ' + change, linux, async t => {
      const root = await mkdtemp(join(tmpdir(), 'rf2f-remove-')), id = randomUUID();
      t.after(() => rm(root, { recursive: true, force: true }));
      const folder = join(root, 'cleanup', id), path = join(folder, 'receipt.json');
      const run = join(folder, 'run'), base = area === 'exports' ? join(folder, 'exports') : run;
      const epoch = join(base, 'crawlee', randomUUID());
      const dir = area === 'scheduler' ? join(epoch, 'key_value_stores', 'default') : base;
      const file = join(dir, area === 'exports' ? randomUUID() + '.json' : area === 'run' ? 'state.json' : '__metadata__.json');
      const target = change === 'directory' ? dir : file, saved = join(root, 'saved');
      await mkdir(run, { recursive: true });
      await mkdir(dir, { recursive: true });
      if (change !== 'directory') await writeFile(file, 'old');
      const items = await inventory(run, 'run', () => {}, t.signal);
      if (area === 'exports') items.unshift(...await inventory(base, 'exports', () => {}, t.signal));
      const files = Number(change !== 'directory');
      await writeReceipt(root, { schema_version: '1', run_id: id, operation_id: randomUUID(), state: 'deleting',
        created_at: new Date().toISOString(), finished_at: null, source_id: 'fixture', snapshot_seq: 1,
        files, bytes: 3 * files, items });
      const original = await readFile(path), apply = () => executeCleanup({ data_dir: root });
      let expected;
      const result = await duringChangeCheck(base, path, async () => {
        // Move the subtree intact. Checking the leaf alone cannot detect
        // that one of the directories leading to it has changed.
        if (change === 'root' || change === 'ancestor') {
          const parent = change === 'root' ? base : epoch;
          const child = change === 'root' ? 'crawlee' : 'key_value_stores';
          const before = await lstat(file, { bigint: true });
          await rename(parent, saved);
          await mkdir(parent);
          await rename(join(saved, child), join(parent, child));
          assert.deepEqual(await lstat(file, { bigint: true }), before);
        }
        if (change === 'directory') { await rename(dir, saved); await mkdir(dir); }
        if (change === 'replace') { await rename(file, saved); await writeFile(file, 'new'); }
        if (change === 'rewrite') await writeFile(file, 'changed');
        if (change === 'link') await link(file, saved);
        if (change === 'mtime') await utimes(file, 10, 10);
        expected = await lstat(target, { bigint: true });
      }, apply);
      if (change === 'unchanged') {
        assert.equal(result.totals.deleted_runs, 1);
        assert.equal(result.totals.deleted_files, files);
        assert.equal((await apply()).totals.deleted_runs, 0);
        return;
      }
      pending(result);
      assert.equal(result.entries.find(e => e.run_id === id).reason, 'unsafe_entry');
      assert.deepEqual(await readFile(path), original);
      assert.equal((await lstat(target, { bigint: true })).ino, expected.ino);
      if (change === 'directory') {
        await rename(dir, join(root, 'other'));
        await rename(saved, dir);
        assert.equal((await apply()).totals.deleted_runs, 1);
        assert.equal((await apply()).totals.deleted_runs, 0);
      } else {
        pending(await apply());
        assert.equal(await readFile(file, 'utf8'), change === 'replace' ? 'new' : change === 'rewrite' ? 'changed' : 'old');
      }
    });
  }
}

for (const area of ['run', 'exports']) for (const change of ['source', 'destination']) {
  test('RF2f final path / staging / ' + area + ' / ' + change, linux, async t => {
    const row = await setup(t);
    const from = area === 'run' ? row.original : join(row.root, 'exports', row.id);
    const to = join(row.folder, area);
    pending(await intercept('rename', move => async (a, b) => {
      if (b === to) throw new Error('stop before move');
      await move(a, b);
    }, row.apply));
    const receipt = await readFile(row.path), target = change === 'source' ? from : to;
    let identity;
    const result = await duringChangeCheck(from, row.path, async () => {
      if (target === from) await rename(from, row.saved);
      await mkdir(target);
      identity = (await lstat(target)).ino;
    }, row.apply);
    pending(result);
    assert.equal(result.entries.find(e => e.run_id === row.id).reason, 'unsafe_entry');
    assert.equal((await lstat(target)).ino, identity);
    assert.deepEqual(await readFile(row.path), receipt);
    await rename(target, join(row.root, 'other'));
    if (target === from) await rename(row.saved, from);
    unlocked(join(row.root, 'maintenance.sqlite'));
    unlocked(join(area === 'run' ? from : row.run, 'writer.sqlite'));
    assert.equal((await row.apply()).totals.deleted_runs, 1);
    assert.equal((await row.apply()).totals.deleted_runs, 0);
  });
}

test('RF2f final path / publication / occupied', linux, async t => {
  const row = await setup(t);
  let identity;
  const result = await intercept('rename', move => async (from, to) => {
    await move(from, to);
    if (to.includes('/prepare-') && to.endsWith('/receipt.json')) {
      await mkdir(row.folder);
      identity = (await lstat(row.folder)).ino;
    }
  }, row.apply);
  assert.equal(result.status, 'partial');
  assert.equal(result.totals.deleted_runs, 0);
  const entry = result.entries.find(e => e.run_id === row.id);
  assert.equal(entry.outcome, 'failed');
  assert.equal(entry.reason, 'unsafe_entry');
  assert.equal(entry.receipt_path, null);
  assert.equal((await lstat(row.folder)).ino, identity);
  assert.deepEqual(await readdir(row.folder), []);
  assert.deepEqual(await readdir(join(row.root, 'cleanup')), [row.id]);
  assert.equal((await readRun(row.id, { data_dir: row.root })).status, 'success');
  await rename(row.folder, row.saved);
  assert.equal((await row.apply()).totals.deleted_runs, 1);
  assert.equal((await row.apply()).totals.deleted_runs, 0);
});

for (const exported of [false, true]) {
  test('RF2f interrupted cleanup needs the listed writer before remaining files, exports=' + exported, linux, async t => {
    const row = await setup(t, exported);
    await interrupt(row);
    await rename(row.writer, row.saved);
    const journal = join(row.run, 'run.sqlite'), before = await readFile(journal);
    const receipt = await readFile(row.path);
    pending(await row.apply());
    assert.deepEqual(await readFile(journal), before);
    assert.deepEqual(await readFile(row.path), receipt);
    if (exported) assert.equal((await readdir(join(row.folder, 'exports'))).length, 1);
    unlocked(row.saved);
    unlocked(join(row.root, 'maintenance.sqlite'));
  });

  test('RF2f interrupted cleanup after the last file needs no new writer, exports=' + exported, linux, async t => {
    const row = await setup(t, exported);
    await interrupt(row, true);
    await assert.rejects(readFile(row.writer), { code: 'ENOENT' });
    assert.equal((await row.apply()).totals.deleted_runs, 1);
    assert.equal((await row.receipt()).state, 'completed');
    assert.deepEqual(await readdir(row.folder), ['receipt.json']);
    assert.equal((await row.apply()).totals.deleted_runs, 0);
  });
}

for (const phase of ['staged', 'deleting', 'first file']) for (const change of ['move', 'replace', 'link', 'touch']) {
  test('RF2f displaced cleanup writer at ' + phase + ' / ' + change, linux, async t => {
    const row = await setup(t);
    let moved = false, later = 0;
    const displace = async () => {
      assert.ok(!moved);
      if (change === 'touch') await utimes(row.writer, 1, 1);
      else if (change === 'link') await link(row.writer, row.saved);
      else {
        await rename(row.writer, row.saved);
        if (change === 'replace') await writeFile(row.writer, 'other');
      }
      moved = true;
    };
    const result = await intercept('rename', move => async (from, to) => {
      await move(from, to);
      if (phase === 'staged' && to === row.run) await displace();
      if (phase === 'deleting' && to === row.path && (await row.receipt()).state === 'deleting') await displace();
    }, () => intercept('unlink', remove => async path => {
      await remove(path);
      if (path.startsWith(row.run + sep) || path.startsWith(join(row.folder, 'exports') + sep)) {
        if (moved) later++;
        else if (phase === 'first file') await displace();
      }
    }, row.apply));
    assert.ok(moved);
    pending(result);
    assert.equal(later, 0);
    assert.equal((await row.receipt()).state, phase === 'staged' ? 'staging' : 'deleting');
    if (phase === 'staged') assert.equal((await readdir(join(row.root, 'exports', row.id))).length, 1);
    if (change === 'replace') assert.equal(await readFile(row.writer, 'utf8'), 'other');
    unlocked(change === 'touch' ? row.writer : row.saved);
    unlocked(join(row.root, 'maintenance.sqlite'));
  });
}

test('RF2f cleanup receipt cannot omit the writer but retain the run database', linux, async t => {
  const row = await setup(t);
  await interrupt(row);
  const receipt = await row.receipt();
  const lock = receipt.items.find(i => i.area === 'run' && i.path === 'writer.sqlite');
  receipt.items = receipt.items.filter(i => i !== lock);
  receipt.files--;
  receipt.bytes -= lock.size;
  await writeFile(row.path, JSON.stringify(receipt));
  await rename(row.writer, row.saved);
  const result = await planCleanup(row.options);
  assert.equal(result.entries.find(e => e.run_id === row.id).reason, 'invalid_cleanup_record');
  assert.equal((await row.apply()).totals.deleted_runs, 0);
  assert.ok((await readFile(join(row.run, 'run.sqlite'))).length);
});

test('RF2f busy staged writer defers deletion and retry completes once', linux, async t => {
  const row = await setup(t);
  await interrupt(row);
  const db = new DatabaseSync(row.writer);
  try {
    db.exec('BEGIN EXCLUSIVE');
    const result = await row.apply();
    pending(result);
    assert.equal(result.entries.find(e => e.run_id === row.id).reason, 'busy');
  } finally { db.close(); }
  assert.equal((await row.apply()).totals.deleted_runs, 1);
  assert.equal((await row.apply()).totals.deleted_runs, 0);
});

// Change the receipt just after the scan acquired its final stat, before
// execution can start a second read. No sleeps or directory order assumptions.
async function afterReceiptScan(row, change) {
  let closed = false, hit = false;
  const result = await intercept('open', open => async (...args) => {
    const file = await open(...args);
    if (args[0] === row.path) {
      const close = file.close.bind(file);
      file.close = async () => { await close(); closed = true; };
    }
    return file;
  }, () => intercept('lstat', stat => async (...args) => {
    const value = await stat(...args);
    if (args[0] === row.path && closed && !hit) {
      hit = true;
      await change();
    }
    return value;
  }, row.apply));
  assert.ok(hit);
  return result;
}

for (const phase of ['staging', 'deleting', 'directories']) {
  for (const change of ['replace', 'operation', 'source', 'snapshot', 'touch']) {
    test('RF2f scan binds pending receipt / ' + phase + ' / ' + change, linux, async t => {
      const row = await setup(t);
      if (phase === 'staging') {
        pending(await intercept('rename', move => async (from, to) => {
          if (to === row.run) throw new Error('stop before staging');
          await move(from, to);
        }, row.apply));
      } else await interrupt(row, phase === 'directories');
      const original = await readFile(row.path), value = JSON.parse(original);
      assert.equal(value.state, phase === 'staging' ? 'staging' : 'deleting');
      const base = phase === 'staging' ? row.original : row.run;
      const contents = await readdir(base, { recursive: true });
      const exports = phase === 'staging' ? join(row.root, 'exports', row.id) : join(row.folder, 'exports');
      const outputs = await readdir(exports);
      let expected = original;
      const result = await afterReceiptScan(row, async () => {
        if (change === 'touch') return utimes(row.path, 1, 1);
        if (change === 'replace') await rename(row.path, row.saved);
        if (change === 'operation') value.operation_id = randomUUID();
        if (change === 'source') value.source_id = 'another';
        if (change === 'snapshot') value.snapshot_seq++;
        expected = Buffer.from(JSON.stringify(value) + '\n');
        await writeFile(row.path, expected);
      });
      assert.equal(result.status, 'partial');
      const entry = result.entries.find(e => e.run_id === row.id);
      assert.equal(entry.outcome, 'failed');
      assert.equal(entry.reason, 'invalid_cleanup_record');
      assert.equal(entry.receipt_path, null);
      assert.deepEqual([result.totals.deleted_runs, result.totals.deleted_files, result.totals.deleted_bytes], [0, 0, 0]);
      assert.deepEqual(await readFile(row.path), expected);
      assert.deepEqual(await readdir(base, { recursive: true }), contents);
      assert.deepEqual(await readdir(exports), outputs);
      unlocked(join(row.root, 'maintenance.sqlite'));
      if (phase !== 'directories') unlocked(join(base, 'writer.sqlite'));
      await writeFile(row.path, original);
      assert.equal((await row.apply()).totals.deleted_runs, 1);
      assert.equal((await row.apply()).totals.deleted_runs, 0);
    });
  }
}

// Only a complete read can establish that a receipt is malformed. Fail
// each filesystem operation independently, including after a valid prefix.
for (const step of ['preview', 'apply scan', 'apply read']) {
  for (const fault of ['first lstat', 'open', 'first stat', 'read', 'later read', 'early EOF', 'last stat', 'last lstat']) {
    test('RF2f receipt I/O / ' + step + ' / ' + fault, linux, async t => {
      const row = await setup(t);
      await interrupt(row);
      const original = await readFile(row.path), contents = await readdir(row.folder, { recursive: true });
      const recheck = step === 'apply read', at = recheck ? 2 : 1;
      const statAt = fault === 'first lstat' ? 2 * at - 1 : 2 * at;
      let hit = 0, opens = 0, closes = 0, checks = 0;
      const fail = () => { hit++; throw new Error('private failure'); };
      const report = await intercept('lstat', stat => async (...args) => {
        if (args[0] === row.path && fault.endsWith('lstat') && ++checks === statAt) fail();
        return stat(...args);
      }, () => intercept('open', open => async (...args) => {
        if (args[0] !== row.path || ++opens !== at) return open(...args);
        if (fault === 'open') fail();
        const file = await open(...args);
        const stat = file.stat.bind(file), read = file.read.bind(file), close = file.close.bind(file);
        let reads = 0;
        file.stat = async (...args) => {
          if (fault === (reads ? 'last stat' : 'first stat')) fail();
          return stat(...args);
        };
        file.read = async (buffer, offset, length, position) => {
          if (fault === 'read' || (reads && fault === 'later read')) fail();
          if (reads && fault === 'early EOF') { hit++; return { bytesRead: 0, buffer }; }
          reads++;
          return read(buffer, offset, Math.min(length, original.length - 1), position);
        };
        file.close = async () => { closes++; await close(); };
        return file;
      }, () => step === 'preview' ? planCleanup(row.options) : row.apply()));
      assert.equal(hit, 1);
      assert.equal(closes, Number(fault !== 'open' && fault !== 'first lstat'));
      assert.equal(report.scan_complete, recheck);
      const entry = report.entries.find(e => e.run_id === row.id);
      assert.equal(entry.reason, 'unreadable');
      assert.doesNotMatch(JSON.stringify(report), /private failure/);
      if (step === 'preview') assert.equal(entry.decision, 'protected');
      else {
        assert.equal(report.status, 'partial');
        assert.equal(entry.outcome, recheck ? 'failed' : 'protected');
        assert.equal(entry.receipt_path, null);
        assert.equal(report.totals.deleted_runs, 0);
      }
      assert.deepEqual(await readFile(row.path), original);
      assert.deepEqual(await readdir(row.folder, { recursive: true }), contents);
      unlocked(join(row.root, 'maintenance.sqlite'));
      unlocked(row.writer);
      assert.equal((await row.apply()).totals.deleted_runs, 1);
      assert.equal((await row.apply()).totals.deleted_runs, 0);
    });
  }
}

for (const step of ['apply scan', 'apply read', 'not selected']) {
  for (const peer of ['candidate', 'pending']) {
    test('RF2f receipt I/O / peer / ' + step + ' / ' + peer, linux, async t => {
      const row = await setup(t, false), other = await setup(t, false);
      await interrupt(row);
      if (peer === 'pending') {
        await interrupt(other);
        await rename(other.folder, join(row.root, 'cleanup', other.id));
      } else await rename(other.original, join(row.root, 'runs', other.id));
      const original = await readFile(row.path), excluded = step === 'not selected';
      const options = { data_dir: row.root, retain_days: 0, run_ids: excluded ? [other.id] : [row.id, other.id] };
      let opens = 0;
      const at = step === 'apply read' ? 2 : 1;
      const result = await intercept('open', open => async (...args) => {
        if (args[0] === row.path && ++opens === at) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return open(...args);
      }, () => executeCleanup(options));
      const blocked = step === 'apply scan';
      assert.equal(opens, excluded ? 0 : at);
      assert.equal(result.status, excluded ? 'completed' : 'partial');
      assert.equal(result.scan_complete, !blocked);
      assert.equal(result.entries.find(e => e.run_id === row.id).reason, excluded ? 'not_selected' : 'unreadable');
      assert.equal(result.entries.find(e => e.run_id === other.id).outcome, blocked ? 'protected' : 'deleted');
      assert.equal(result.totals.deleted_runs, blocked ? 0 : 1);
      assert.deepEqual(await readFile(row.path), original);
      const retry = () => executeCleanup({ data_dir: row.root, retain_days: 0 });
      assert.equal((await retry()).totals.deleted_runs, blocked ? 2 : 1);
      assert.equal((await retry()).totals.deleted_runs, 0);
    });
  }
}

for (const step of ['preview', 'apply scan', 'apply read']) {
  for (const fault of ['close', 'read and close', 'cancel and close']) {
    test('RF2f scan reports receipt handle failure / ' + step + ' / ' + fault, linux, async t => {
      const row = await setup(t, false);
      await interrupt(row);
      const controller = new AbortController(), original = await readFile(row.path);
      const options = { ...row.options, signal: controller.signal };
      let reads = 0, closes = 0;
      const task = intercept('open', open => async (...args) => {
        const file = await open(...args);
        if (args[0] !== row.path || ++reads !== (step === 'apply read' ? 2 : 1)) return file;
        const close = file.close.bind(file);
        if (fault === 'read and close') file.read = async () => { throw new Error('private read'); };
        file.close = async () => {
          closes++;
          await close();
          if (fault === 'cancel and close') controller.abort();
          throw new Error('private close');
        };
        return file;
      }, () => step === 'preview' ? planCleanup(options) : executeCleanup(options));
      if (step === 'apply read') {
        const result = await task, entry = result.entries.find(e => e.run_id === row.id);
        assert.equal(result.status, 'partial');
        assert.equal(entry.outcome, 'failed');
        assert.equal(entry.reason, 'storage_error');
        assert.equal(result.totals.deleted_runs, 0);
        assert.doesNotMatch(JSON.stringify(result), /private/);
      } else await assert.rejects(task, { code: 'STORAGE_ERROR' });
      assert.equal(closes, 1);
      assert.deepEqual(await readFile(row.path), original);
      unlocked(join(row.root, 'maintenance.sqlite'));
      unlocked(row.writer);
      assert.equal((await row.apply()).totals.deleted_runs, 1);
    });
  }
}

for (const run of [planCleanup, executeCleanup]) for (const malformed of [false, true]) {
  test('RF2f scan notices cancellation at last empty receipt / ' + run.name + ' / malformed=' + malformed, linux, async t => {
    const row = await setup(t, false);
    assert.equal((await row.apply()).totals.deleted_runs, 1);
    if (malformed) await writeFile(row.path, '{');
    const controller = new AbortController();
    await assert.rejects(intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[0] === row.path) controller.abort();
      return file;
    }, () => run({ ...row.options, signal: controller.signal })), { code: 'CANCELLED' });
    unlocked(join(row.root, 'maintenance.sqlite'));
    const preview = await planCleanup(row.options);
    assert.equal(preview.entries.find(e => e.run_id === row.id).reason,
      malformed ? 'invalid_cleanup_record' : 'cleanup_completed');
  });
}

for (const run of [planCleanup, executeCleanup]) for (const malformed of [false, true]) {
  test('RF2f scan stops before the next receipt / ' + run.name + ' / malformed=' + malformed, linux, async t => {
    const row = await setup(t, false);
    assert.equal((await row.apply()).totals.deleted_runs, 1);
    const completed = await row.receipt(), controller = new AbortController();
    const id = randomUUID(), folder = join(row.root, 'cleanup', id);
    await mkdir(folder);
    if (malformed) await writeFile(row.path, '{');
    await writeFile(join(folder, 'receipt.json'), malformed ? '{' :
      JSON.stringify({ ...completed, run_id: id, operation_id: randomUUID() }));
    let opened = 0, closed = 0;
    await assert.rejects(intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (!String(args[0]).endsWith(sep + 'receipt.json')) return file;
      opened++;
      const close = file.close.bind(file);
      file.close = async () => {
        await close();
        if (++closed === 1) controller.abort();
        else throw new Error('unexpected second read');
      };
      return file;
    }, () => run({ data_dir: row.root, signal: controller.signal })), { code: 'CANCELLED' });
    assert.deepEqual([opened, closed], [1, 1]);
    unlocked(join(row.root, 'maintenance.sqlite'));
  });
}

test('RF2f scan starts fresh after a separate public preview', linux, async t => {
  const row = await setup(t);
  await interrupt(row);
  const preview = await planCleanup(row.options);
  assert.equal(preview.entries.find(e => e.run_id === row.id).reason, 'cleanup_pending');
  await utimes(row.path, 1, 1);
  assert.equal((await row.apply()).totals.deleted_runs, 1);
});

// Production writes a private receipt first. Subsequent receipts replace
// the published inventory and are the commit points for the two transitions.
async function duringReceipt(row, phase, boundary, effect, run) {
  const number = phase === 'deleting' ? 1 : 2;
  let temp, opened = 0, closed = 0, hit = false, previous;
  const change = async () => {
    if (hit) return;
    hit = true;
    await effect(previous);
  };
  const result = await intercept('open', open => async (...args) => {
    const file = await open(...args);
    if (args[1] !== 'wx+' || !args[0].startsWith(join(row.folder, 'receipt-')) || ++opened !== number) return file;
    temp = args[0];
    previous = await readFile(row.path);
    for (const name of ['writeFile', 'sync', 'read', 'close']) {
      const original = file[name].bind(file);
      file[name] = async (...values) => {
        const value = await original(...values);
        if (name === 'close') closed++;
        if (name === boundary) await change();
        return value;
      };
    }
    return file;
  }, () => intercept('lstat', stat => async (...args) => {
    const value = await stat(...args);
    if (boundary === 'stat' && args[0] === temp && closed) await change();
    return value;
  }, () => intercept('rename', move => async (from, to) => {
    await move(from, to);
    if (boundary === 'rename' && from === temp) await change();
  }, run)));
  assert.ok(hit);
  assert.equal(closed, 1);
  await assert.rejects(lstat(temp), { code: 'ENOENT' });
  unlocked(join(row.root, 'maintenance.sqlite'));
  return { result, previous };
}

for (const phase of ['deleting', 'completed']) {
  for (const boundary of ['writeFile', 'sync', 'read', 'close', 'stat', 'rename']) {
    test('RF2f receipt cancellation at ' + phase + ' / ' + boundary, linux, async t => {
      const row = await setup(t), stop = new AbortController();
      const { result, previous } = await duringReceipt(row, phase, boundary, () => stop.abort(),
        () => executeCleanup({ ...row.options, signal: stop.signal }));
      const committed = boundary === 'rename', done = committed && phase === 'completed';
      const entry = result.entries.find(e => e.run_id === row.id);
      assert.equal(result.status, done ? 'completed' : 'cancelled');
      assert.equal(entry.outcome, done ? 'deleted' : 'pending');
      assert.equal(entry.reason, done ? 'expired' : 'cancelled');
      assert.equal(result.totals.deleted_runs, Number(done));
      assert.equal(result.totals.deleted_files, done ? JSON.parse(previous).files : 0);
      if (committed) assert.equal((await row.receipt()).state, phase);
      else assert.deepEqual(await readFile(row.path), previous);
      if (phase === 'deleting') {
        unlocked(row.writer);
        assert.ok((await readFile(join(row.run, 'run.sqlite'))).length);
        assert.equal((await readdir(join(row.folder, 'exports'))).length, 1);
      }
      const again = await row.apply();
      assert.equal(again.totals.deleted_runs, Number(!done));
      assert.equal((await row.receipt()).operation_id, JSON.parse(previous).operation_id);
      assert.equal((await row.receipt()).state, 'completed');
      assert.equal((await row.apply()).totals.deleted_runs, 0);
    });
  }

  for (const boundary of ['sync', 'close']) {
    test('RF2f receipt simultaneous stop and failure at ' + phase + ' / ' + boundary, linux, async t => {
      const row = await setup(t), stop = new AbortController();
      const { result, previous } = await duringReceipt(row, phase, boundary, () => {
        stop.abort();
        throw new Error('private receipt failure');
      }, () => executeCleanup({ ...row.options, signal: stop.signal }));
      pending(result);
      assert.equal(result.entries.find(e => e.run_id === row.id).reason, 'storage_error');
      assert.doesNotMatch(JSON.stringify(result), /private receipt failure/);
      assert.deepEqual(await readFile(row.path), previous);
      assert.equal((await row.apply()).totals.deleted_runs, 1);
    });
  }

  test('RF2f receipt loses maintenance lock at ' + phase, linux, async t => {
    const row = await setup(t), maintenance = join(row.root, 'maintenance.sqlite');
    const { previous } = await duringReceipt(row, phase, 'stat', () => rename(maintenance, row.saved), async () => {
      try { await assert.rejects(row.apply(), { code: 'STORAGE_ERROR' }); }
      finally { await rename(row.saved, maintenance); }
    });
    assert.deepEqual(await readFile(row.path), previous);
    assert.equal((await row.apply()).totals.deleted_runs, 1);
    assert.equal((await row.receipt()).operation_id, JSON.parse(previous).operation_id);
  });

  for (const change of ['rewrite', 'remove', 'replace']) {
    test('RF2f receipt revision at final temporary stat ' + phase + ' / ' + change, linux, async t => {
      const row = await setup(t);
      const { result, previous } = await duringReceipt(row, phase, 'stat', async bytes => {
        if (change !== 'rewrite') await rename(row.path, row.path + '.saved');
        if (change !== 'remove') await writeFile(row.path, bytes + ' ');
      }, row.apply);
      pending(result);
      if (change === 'remove') await assert.rejects(readFile(row.path), { code: 'ENOENT' });
      else assert.equal(await readFile(row.path, 'utf8'), previous + ' ');
      await writeFile(row.path, previous);
      assert.equal((await row.apply()).totals.deleted_runs, 1);
      assert.equal((await row.receipt()).operation_id, JSON.parse(previous).operation_id);
    });
  }
}

for (const boundary of ['sync', 'close', 'stat']) for (const change of ['move', 'touch']) {
  test('RF2f receipt loses writer at ' + boundary + ' / ' + change, linux, async t => {
    const row = await setup(t);
    const { result, previous } = await duringReceipt(row, 'deleting', boundary, async () => {
      if (change === 'move') await rename(row.writer, row.saved);
      else await utimes(row.writer, 1, 1);
    }, row.apply);
    pending(result);
    assert.equal((await row.receipt()).state, 'staging');
    assert.deepEqual(await readFile(row.path), previous);
    unlocked(change === 'move' ? row.saved : row.writer);
    assert.ok((await readFile(join(row.run, 'run.sqlite'))).length);
  });
}

test('RF2f receipt preparation rejects a changed writer before claiming the run', linux, async t => {
  const row = await setup(t);
  const writer = join(row.original, 'writer.sqlite');
  let touched = false;
  const failed = await intercept('rename', move => async (from, to) => {
    await move(from, to);
    if (to.includes('/prepare-') && to.endsWith('/receipt.json')) {
      await utimes(writer, 1, 1);
      touched = true;
    }
  }, row.apply);
  assert.ok(touched);
  assert.equal(failed.totals.failed, 1);
  assert.equal(failed.totals.pending, 0);
  assert.deepEqual(await readdir(join(row.root, 'cleanup')), []);
  unlocked(writer);
  assert.equal((await row.apply()).totals.deleted_runs, 1);
});

// A rename or removal can be visible to the next apply even though the
// process never completed the directory sync that follows it.
for (const exported of [false, true]) {
  const stages = ['receipt', 'runs', 'staged run', 'deleting', 'run file', 'last file', 'nested directory', 'run directory'];
  if (exported) stages.push('exports', 'staged exports', 'export file', 'export directory');
  for (const stage of stages) {
    test('RF2f retry repeats interrupted directory sync at ' + stage + ', exports=' + exported, linux, async t => {
      const row = await setup(t, exported);
      const { root, folder, run, path, apply } = row;
      const output = join(folder, 'exports');
      const [epoch] = await readdir(join(row.original, 'crawlee'));
      const [operation, target, dir] = {
        receipt: ['rename', folder, join(root, 'cleanup')],
        runs: ['rename', run, join(root, 'runs')],
        'staged run': ['rename', run, folder],
        exports: ['rename', output, join(root, 'exports')],
        'staged exports': ['rename', output, folder],
        deleting: ['rename', path, folder],
        'run file': ['unlink', join(run, 'records.jsonl'), run],
        'export file': ['unlink', output, output],
        'last file': ['unlink', row.writer, run],
        'nested directory': ['rmdir', join(run, 'crawlee', epoch), join(run, 'crawlee')],
        'run directory': ['rmdir', run, folder],
        'export directory': ['rmdir', output, folder],
      }[stage];
      let armed = false, failures = 0, closed = 0;
      const fail = () => intercept('open', open => async (...args) => {
        const file = await open(...args);
        if (armed && args[0] === dir) {
          const close = file.close.bind(file);
          file.sync = async () => { failures++; throw new Error('directory sync interrupted'); };
          file.close = async () => { closed++; await close(); };
        }
        return file;
      }, apply);
      const first = await intercept(operation, action => async (...args) => {
        await action(...args);
        const changed = args.at(-1);
        if (stage === 'export file' ? changed.startsWith(output + sep) : changed === target) armed = true;
      }, fail);
      pending(first);
      assert.equal(failures, 1);
      const original = await readFile(path), receipt = JSON.parse(original);
      assert.equal(receipt.state, operation === 'rename' && stage !== 'deleting' ? 'staging' : 'deleting');
      const changes = [];
      const track = (name, next) => intercept(name, action => async (...args) => {
        changes.push([name, ...args]);
        return action(...args);
      }, next);
      const retry = await track('rename', () => track('unlink', () => track('rmdir', fail)));
      assert.deepEqual(changes, []);
      pending(retry);
      assert.equal(retry.entries.find(entry => entry.run_id === row.id).reason, 'storage_error');
      assert.equal(failures, 2);
      assert.equal(closed, 2);
      assert.deepEqual(await readFile(path), original);
      if (stage === 'last file' || operation === 'rmdir') assert.equal(fs.existsSync(row.writer), false);
      else unlocked(join(stage === 'receipt' ? row.original : run, 'writer.sqlite'));
      unlocked(join(root, 'maintenance.sqlite'));
      const recovered = await apply();
      assert.equal(recovered.totals.deleted_runs, 1);
      assert.equal(recovered.totals.deleted_files, receipt.files);
      assert.equal(recovered.totals.deleted_bytes, receipt.bytes);
      assert.equal((await row.receipt()).operation_id, receipt.operation_id);
      assert.deepEqual(await readdir(folder), ['receipt.json']);
      assert.equal((await apply()).totals.deleted_runs, 0);
    });
  }
}

for (const stage of ['close', 'close and unlink', 'sync and close', 'sync, close and unlink']) {
  test('RF2f export counts distinct failures once at ' + stage, async t => {
    const row = await setup(t, false);
    const directory = join(row.root, 'exports', row.id);
    let closes = 0, unlinks = 0, temporary;
    const fail = () => { throw new Error('private export fixture'); };
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[1] === 'wx+' && args[0].startsWith(directory + sep) && args[0].endsWith('.tmp')) {
        temporary = args[0];
        const close = file.close.bind(file);
        file.close = async () => { closes++; await close(); fail(); };
        if (stage.includes('sync')) file.sync = async () => fail();
      }
      return file;
    }, () => intercept('unlink', remove => async path => {
      if (path === temporary) {
        unlinks++;
        if (stage.includes('unlink')) fail();
      }
      await remove(path);
    }, () => assert.rejects(exportRun(row.id, { data_dir: row.root, format: 'json' }), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      const failures = error.cause?.errors ?? [error];
      assert.equal(failures.length, 1 + Number(stage.includes('sync')) + Number(stage.includes('unlink')));
      assert.equal(new Set(failures).size, failures.length);
      for (const cause of failures) {
        assert.equal(cause.code, 'STORAGE_ERROR');
        assert.doesNotMatch(cause.message, /private export fixture/);
      }
      return true;
    })));
    assert.equal(closes, 1);
    assert.equal(unlinks, 1);
    assert.deepEqual((await readdir(directory)).map(name => join(directory, name)), stage.includes('unlink') ? [temporary] : []);
    unlocked(join(row.original, 'writer.sqlite'));
    const retry = await exportRun(row.id, { data_dir: row.root, format: 'json' });
    assert.equal(retry.records, 1);
  });
}

// Give the initial write an exactly representable timestamp so that a later
// rewrite can preserve size and mtime across link-count changes.
const stamp = 1700000000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
async function verifiedExport(row, format, signal) {
  const result = await exportRun(row.id, { data_dir: row.root, format, signal });
  const bytes = await readFile(join(row.root, result.path));
  assert.equal(result.bytes, bytes.length);
  assert.equal(result.sha256, sha256(bytes));
  return result;
}

async function atPublication(row, stage, change, task) {
  const dir = join(row.root, 'exports', row.id);
  let target, temporary, syncs = 0, hits = 0, presentAtRollback = false;
  const inject = async step => {
    if (step === stage) { hits++; await change(target); }
  };
  await intercept('open', open => async (...args) => {
    const file = await open(...args);
    const sync = file.sync.bind(file);
    if (args[1] === 'wx+' && args[0].startsWith(dir + sep) && args[0].endsWith('.tmp')) {
      temporary = args[0];
      file.sync = async () => { await file.utimes(stamp, stamp); await sync(); };
    } else if (args[0] === dir) {
      file.sync = async () => {
        await sync();
        // Only the first two syncs are publication. A later sync persists
        // rollback, after the file used by the injector has been removed.
        if (++syncs <= 2) await inject(syncs === 1 ? 'first sync' : 'last sync');
        else presentAtRollback ||= fs.existsSync(target);
      };
    }
    return file;
  }, () => intercept('link', linkFile => async (from, to) => {
    await linkFile(from, to);
    if (from === temporary) { target = to; await inject('link'); }
  }, () => intercept('unlink', remove => async path => {
    await remove(path);
    if (target && path === temporary) await inject('unlink');
  }, task)));
  assert.equal(hits, 1);
  assert.equal(presentAtRollback, false);
}

async function rewrite(path) {
  const before = await lstat(path, { bigint: true }), bytes = await readFile(path);
  bytes[0] ^= 1;
  await writeFile(path, bytes);
  await utimes(path, stamp, stamp);
  const after = await lstat(path, { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
}

for (const format of ['json', 'jsonl', 'csv']) for (const stage of ['link', 'first sync', 'unlink', 'last sync']) {
  test('RF2f export restored mtime ' + format + ' / ' + stage, async t => {
    const row = await setup(t, false);
    await atPublication(row, stage, rewrite, () => assert.rejects(
      exportRun(row.id, { data_dir: row.root, format }), { code: 'STORAGE_ERROR' }));
    assert.deepEqual(await readdir(join(row.root, 'exports', row.id)), []);
    assert.equal((await verifiedExport(row, format)).records, 1);
  });
}

for (const stage of ['link', 'last sync']) {
  test('RF2f export permissions changed at ' + stage, linux, async t => {
    const row = await setup(t, false);
    await atPublication(row, stage, path => chmod(path, 0o640), () => assert.rejects(
      exportRun(row.id, { data_dir: row.root, format: 'json' }), { code: 'STORAGE_ERROR' }));
    assert.deepEqual(await readdir(join(row.root, 'exports', row.id)), []);
    const report = await verifiedExport(row, 'json');
    assert.equal((await lstat(join(row.root, report.path))).mode & 0o077, 0);
  });
}

for (const name of ['writer.sqlite', 'run.sqlite']) for (const phase of ['sync', 'close']) {
  test('RF2f export avoids linking after loss of ' + name + ' at ' + phase, linux, async t => {
    const row = await setup(t, false), path = join(row.original, name);
    const dir = join(row.root, 'exports', row.id);
    let moved = false, links = 0;
    await intercept('open', open => async (...args) => {
      const file = await open(...args);
      if (args[1] === 'wx+' && args[0].startsWith(dir + sep) && args[0].endsWith('.tmp')) {
        const original = file[phase].bind(file);
        file[phase] = async () => { await original(); await rename(path, row.saved); moved = true; };
      }
      return file;
    }, () => intercept('link', publish => async (...args) => {
      links++;
      return publish(...args);
    }, () => assert.rejects(exportRun(row.id, { data_dir: row.root, format: 'csv' }), { code: 'STORAGE_ERROR' })));
    assert.ok(moved);
    assert.equal(links, 0);
    assert.deepEqual(await readdir(dir), []);
    await rename(row.saved, path);
    assert.equal((await verifiedExport(row, 'csv')).records, 1);
  });
}

for (const stage of ['open', 'stat', 'read', 'early EOF', 'close', 'read and close', 'rewrite on close',
  'replace on close', 'short reads', 'empty', 'cancel after link']) {
  test('RF2f export final verification / ' + stage, async t => {
    const row = await setup(t, false, stage === 'empty'), dir = join(row.root, 'exports', row.id);
    const control = new AbortController();
    let opens = 0, reads = 0, closes = 0, target;
    const fail = () => { throw new Error('private verification detail'); };
    await intercept('open', open => async (...args) => {
      const path = args[0];
      if (!path.startsWith(dir + sep) || !path.endsWith('.jsonl')) return open(...args);
      target = path;
      opens++;
      if (stage === 'open') fail();
      const file = await open(...args), read = file.read.bind(file), close = file.close.bind(file);
      if (stage === 'stat') file.stat = async () => fail();
      file.read = async (buffer, offset, length, position) => {
        reads++;
        if (stage.includes('read') && stage !== 'short reads') fail();
        if (stage === 'early EOF') return { buffer, bytesRead: 0 };
        return read(buffer, offset, stage === 'short reads' ? Math.min(7, length) : length, position);
      };
      file.close = async () => {
        closes++;
        await close();
        if (stage === 'close' || stage === 'read and close') fail();
        if (stage === 'rewrite on close') await writeFile(path, 'changed');
        if (stage === 'replace on close') { await rename(path, row.saved); await writeFile(path, 'other'); }
      };
      return file;
    }, () => intercept('link', publish => async (...args) => {
      await publish(...args);
      if (stage === 'cancel after link') control.abort();
    }, async () => {
      if (['empty', 'short reads', 'cancel after link'].includes(stage)) {
        const result = await verifiedExport(row, 'jsonl', control.signal);
        assert.equal(result.records, stage === 'empty' ? 0 : 1);
        if (stage === 'empty') { assert.equal(result.bytes, 0); assert.equal(reads, 0); }
        if (stage === 'short reads') assert.ok(reads > 1);
        if (stage === 'cancel after link') assert.ok(control.signal.aborted);
      } else {
        await assert.rejects(exportRun(row.id, { data_dir: row.root, format: 'jsonl' }), error => {
          assert.equal(error.code, 'STORAGE_ERROR');
          const errors = error.cause?.errors ?? [error];
          assert.equal(errors.length, ['read and close', 'replace on close'].includes(stage) ? 2 : 1);
          for (const cause of errors) assert.doesNotMatch(cause.message, /private verification detail/);
          return true;
        });
        if (stage === 'replace on close') assert.equal(await readFile(target, 'utf8'), 'other');
        else assert.deepEqual(await readdir(dir), []);
      }
    }));
    assert.equal(opens, 1);
    assert.equal(closes, stage === 'open' ? 0 : 1);
    unlocked(join(row.original, 'writer.sqlite'));
    assert.equal((await verifiedExport(row, 'jsonl')).records, stage === 'empty' ? 0 : 1);
  });
}

// Recreate the path after the native close, without moving the old file
// aside. A filesystem can immediately reuse its inode for the new file.
for (const format of ['json', 'jsonl', 'csv']) for (const phase of ['writer', 'budget', 'reader', 'read failure']) {
  test('RF2f export keeps a recreated path after ' + phase + ' / ' + format, async t => {
    const row = await setup(t, false), dir = join(row.root, 'exports', row.id);
    const writer = phase === 'writer' || phase === 'budget';
    let replaced, replacement;
    await intercept('open', open => async (...args) => {
      const file = await open(...args), path = args[0];
      if (!path.startsWith(dir + sep) || (writer ? args[1] !== 'wx+' : !path.endsWith('.' + format))) return file;
      const close = file.close.bind(file);
      if (phase === 'read failure') file.read = async () => { throw new Error('read failed'); };
      file.close = async () => {
        const old = await file.stat({ bigint: true });
        await close();
        await fs.promises.unlink(path);
        replacement = Buffer.alloc(Number(old.size) || 17, 0x6a);
        await writeFile(path, replacement, { flag: 'wx', mode: 0o600 });
        replaced = path;
      };
      return file;
    }, () => assert.rejects(exportRun(row.id, {
      data_dir: row.root, format, ...(phase === 'budget' ? { max_bytes: 1 } : {}),
    }), { code: 'STORAGE_ERROR' }));
    assert.ok(replaced);
    assert.deepEqual(await readFile(replaced), replacement);
    assert.deepEqual((await readdir(dir)).map(name => join(dir, name)), [replaced]);
    unlocked(join(row.original, 'writer.sqlite'));
    assert.equal((await verifiedExport(row, format)).records, 1);
    assert.deepEqual(await readFile(replaced), replacement);
  });
}

for (const fault of ['open', 'stat', 'different file', 'open and close', 'rollback', 'late close', 'budget and close', 'read and close']) {
  test('RF2f export identity handle / ' + fault, async t => {
    const row = await setup(t, false), dir = join(row.root, 'exports', row.id);
    const order = [];
    let temporary, target, opened = 0;
    const fail = () => { throw new Error('private identity detail'); };
    const initial = ['open', 'stat', 'different file', 'open and close'].includes(fault);
    const acquired = !fault.startsWith('open');
    const published = ['rollback', 'late close', 'read and close'].includes(fault);
    if (fault === 'different file') await writeFile(row.saved, 'unrelated');
    await intercept('unlink', remove => async path => {
      if (path === temporary) order.push('remove temporary');
      if (path === target) order.push('rollback');
      return remove(path);
    }, () => intercept('open', open => async (...args) => {
      const path = args[0];
      if (!path.startsWith(dir + sep)) return open(...args);
      if (args[1] === 'wx+') {
        temporary = path;
        const file = await open(...args), close = file.close.bind(file);
        file.close = async () => {
          order.push('close writer');
          await close();
          if (fault === 'open and close') fail();
        };
        return file;
      }
      if (path === temporary) {
        opened++;
        if (!acquired) fail();
        const pin = await open(fault === 'different file' ? row.saved : path, args[1]);
        const close = pin.close.bind(pin);
        if (fault === 'stat') pin.stat = async () => fail();
        pin.close = async () => {
          order.push('close identity');
          await close();
          if (['late close', 'budget and close', 'read and close'].includes(fault)) fail();
        };
        return pin;
      }
      target = path;
      const reader = await open(...args);
      if (fault !== 'late close') reader.read = async () => fail();
      return reader;
    }, () => assert.rejects(exportRun(row.id, {
      data_dir: row.root, format: 'json', ...(fault === 'budget and close' ? { max_bytes: 1 } : {}),
    }), error => {
      assert.equal(error.code, 'STORAGE_ERROR');
      const failures = error.cause?.errors ?? [error];
      assert.equal(failures.length, fault.includes('and close') ? 2 : 1);
      if (fault === 'budget and close') assert.equal(failures[0].code, 'BUDGET_EXCEEDED');
      for (const cause of failures) assert.doesNotMatch(cause.message, /private identity detail/);
      return true;
    })));
    assert.equal(opened, 1);
    assert.equal(!!target, published);
    const expected = initial ? ['remove temporary', 'close writer'] : ['close writer', 'remove temporary'];
    if (published && fault !== 'late close') expected.push('rollback');
    if (acquired) expected.push('close identity');
    assert.deepEqual(order, expected);
    if (fault === 'late close') {
      assert.equal(JSON.parse(await readFile(target, 'utf8')).length, 1);
      assert.equal((await readdir(dir)).length, 1);
    } else assert.deepEqual(await readdir(dir), []);
    if (fault === 'different file') assert.equal(await readFile(row.saved, 'utf8'), 'unrelated');
    unlocked(join(row.original, 'writer.sqlite'));
    assert.equal((await verifiedExport(row, 'json')).records, 1);
  });
}
