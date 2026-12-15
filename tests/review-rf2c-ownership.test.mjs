import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import threads from 'node:worker_threads';
import { parsePlugin } from '../dist/adapters/plugin.js';
import { ImpitBackend, statusError } from '../dist/backends/impit.js';
import { CollectorError } from '../dist/contracts/errors.js';
import { collect, readRun, validateConfig } from '../dist/index.js';
import { source } from './fixture.mjs';
import { moduleCode, pluginSource, validResult } from './plugin-fixture.mjs';

const url = 'http://127.0.0.1/page';
const fault = code => new CollectorError(code, 'fixture', 'Classified failure.');
const config = validateConfig(source({ respect_robots_txt: false, limits: { min_interval_ms: 0, http_timeout_ms: 2000 } }));

function backend(t, fetch) {
  const b = new ImpitBackend(config);
  b.client = { fetch };
  t.after(async () => {
    await b.close();
    assert.equal(b.operations.size, 0);
    assert.equal(b.proxy.exchanges?.size ?? 0, 0);
  });
  return b;
}

// A timeout in the active read is retryable. The same timer firing while
// retiring a failed response must not reclassify the completed operation.
for (const [kind, code, retryable] of [
  ['size', 'CONTENT_TOO_LARGE', false], ['redirect', 'CONTENT_INVALID', false],
  ['read', 'NETWORK_ERROR', true], ['decode', 'PARSE_ERROR', false],
]) for (const cleanup of ['ok', 'error', 'storage']) {
  test('RF2c HTTP deadline during ' + kind + ' cleanup ' + cleanup, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const trace = [];
    const release = () => {
      t.mock.timers.tick(2500);
      if (cleanup === 'storage') throw fault('STORAGE_ERROR');
      if (cleanup === 'error') throw new Error('private release detail');
    };
    let first = true;
    const reader = {
      async read() {
        if (kind === 'read') throw new Error('private read detail');
        if (!first) return { done: true };
        first = false;
        return { done: false, value: kind === 'size' ? Buffer.from('abc') : Uint8Array.of(255) };
      },
      async cancel() { trace.push('cancel'); release(); },
      releaseLock() { trace.push('unlock'); if (kind === 'decode') release(); },
    };
    const b = backend(t, async () => ({
      status: kind === 'redirect' ? 302 : 200, headers: new Headers(),
      body: { getReader: () => reader, async cancel() { trace.push('body'); release(); } },
    }));
    const result = await b.fetch(url, t.signal, false, 2).catch(e => e);
    assert.equal(result.code, cleanup === 'storage' ? 'STORAGE_ERROR' : code);
    assert.equal(result.retryable, cleanup === 'storage' ? false : retryable);
    if (cleanup !== 'ok') {
      assert.ok(result.cause instanceof AggregateError);
      assert.deepEqual(result.cause.errors.map(e => e.code), [code, cleanup === 'storage' ? 'STORAGE_ERROR' : 'INTERNAL_ERROR']);
    }
    assert.deepEqual(trace, kind === 'redirect' ? ['body'] : kind === 'decode' ? ['unlock'] : ['cancel', 'unlock']);
  });
}

for (const status of [200, 401, 429]) for (const reason of ['CANCELLED', 'PAUSED', 'close']) {
  test('RF2c HTTP stop during final release ' + status + ' ' + reason, async t => {
    const control = new AbortController();
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    let releases = 0, settled = false;
    const release = async () => { releases++; entered.resolve(); await gate.promise; };
    const b = backend(t, async () => ({
      status, headers: new Headers(), body: { cancel: release,
        getReader: () => ({ read: async () => ({ done: true }), releaseLock: release }) },
    }));
    const work = b.fetch(url, control.signal, false).finally(() => { settled = true; });
    const rejected = assert.rejects(work, { code: reason === 'close' ? 'CANCELLED' : reason });
    await entered.promise;
    const closing = reason === 'close' ? b.close() : control.abort(fault(reason));
    await tick();
    const early = settled;
    gate.resolve();
    await Promise.all([closing, rejected]);
    assert.equal(early, false);
    assert.equal(releases, 1);
    assert.equal(b.network_requests, 1);
  });
}

for (const at of ['before dispatch', 'request']) for (const kind of ['message', 'storage', 'cancel']) {
  test('RF2c HTTP unreadable diagnostic during ' + at + ' ' + kind, async t => {
    let reads = 0;
    const control = new AbortController();
    const fail = async () => {
      if (kind === 'cancel') control.abort();
      const cause = kind === 'storage' ? fault('STORAGE_ERROR') : new Error();
      throw Object.defineProperty(cause, 'message', { get() { reads++; throw new Error('private diagnostic'); } });
    };
    const b = backend(t, fail);
    if (at === 'before dispatch') b.cookieJar.getCookieString = fail;
    const outcome = await b.fetch(url, control.signal).catch(e => e);
    assert.equal(outcome.code, { storage: 'STORAGE_ERROR', cancel: 'CANCELLED', message: 'NETWORK_ERROR' }[kind]);
    assert.equal(reads, kind === 'storage' ? 0 : 1);
    assert.equal(b.network_requests, at === 'request' ? 1 : 0);
  });
}

test('RF2c HTTP deadline during active read still cancels and waits for release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = Promise.withResolvers();
  const trace = [];
  const b = backend(t, async () => ({
    status: 200, headers: new Headers(), body: { getReader: () => ({
      read() { trace.push('read'); t.mock.timers.tick(2500); return read.promise; },
      async cancel() { trace.push('cancel'); read.resolve({ done: true }); await tick(); trace.push('released'); },
      releaseLock() { trace.push('unlock'); },
    }) },
  }));
  await assert.rejects(b.fetch(url, t.signal, false), { code: 'TIMEOUT', retryable: true });
  assert.deepEqual(trace, ['read', 'cancel', 'released', 'unlock']);
});

for (const phase of ['read', 'cancel', 'neither']) {
  test('RF2c HTTP pause while cancelling a failed read with storage failure at ' + phase, async t => {
    const control = new AbortController();
    const b = backend(t, async () => ({
      status: 200, headers: new Headers(), body: { getReader: () => ({
        async read() { throw phase === 'read' ? fault('STORAGE_ERROR') : new Error('read failed'); },
        async cancel() {
          control.abort(fault('PAUSED'));
          if (phase === 'cancel') throw fault('STORAGE_ERROR');
        },
        releaseLock() {},
      }) },
    }));
    await assert.rejects(b.fetch(url, control.signal, false), { code: phase === 'neither' ? 'PAUSED' : 'STORAGE_ERROR' });
  });
}

const page = { url, status: 200, media_type: 'text/html', text: '<h1>Fixture</h1>', retry_after: null };
const adapter = validateConfig(pluginSource({ limits: { adapter_timeout_ms: 2000 } }));
const success = { ok: true, text: JSON.stringify({ api_version: '1', validation: 'valid_empty', records: [], links: [] }) };

function setup(t, hooks = {}) {
  const control = new AbortController();
  let worker, terminations = 0;
  const original = threads.Worker;
  threads.Worker = class extends EventEmitter {
    stdout = new PassThrough();
    stderr = new PassThrough();
    constructor() { super(); hooks.construct?.(control); worker = this; }
    on(event, fn) { super.on(event, fn); hooks.listen?.(event, control); return this; }
    async terminate() { terminations++; await hooks.terminate?.(); return 0; }
  };
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = original; syncBuiltinESMExports(); });
  const result = parsePlugin(page, adapter, {}, control.signal).catch(error => error);
  const released = () => {
    assert.equal(terminations, worker ? 1 : 0);
    assert.equal(getEventListeners(control.signal, 'abort').length, 0);
    if (worker) {
      assert.deepEqual(worker.eventNames(), []);
      for (const stream of [worker.stdout, worker.stderr]) {
        assert.equal(stream.listenerCount('data'), 0);
        assert.equal(stream.listenerCount('error'), 0);
      }
    }
  };
  return { worker, control, result, released };
}

for (const source of ['stdout', 'stderr', 'messageerror']) {
  const emit = worker => source === 'messageerror'
    ? worker.emit(source, new Error('private message detail'))
    : worker[source].emit('error', new Error('private stream detail'));
  test('RF2c Worker ' + source + ' before a valid message fails once', async t => {
    const { worker, result, released } = setup(t);
    let escaped;
    try { emit(worker); } catch (error) { escaped = error; }
    worker.emit('message', success);
    const failure = await result;
    released();
    assert.equal(escaped, undefined);
    assert.equal(failure.code, 'PARSE_ERROR');
    assert.doesNotMatch(failure.message, /private/);
  });
  for (const first of ['success', 'PAUSED']) {
    test('RF2c Worker ' + source + ' during termination preserves ' + first, async t => {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const { worker, result, control, released } = setup(t, {
        terminate: async () => { entered.resolve(); await release.promise; },
      });
      if (first === 'success') worker.emit('message', success);
      else control.abort(fault(first));
      await entered.promise;
      let observed;
      try { observed = emit(worker); } catch { observed = false; }
      release.resolve();
      const value = await result;
      released();
      assert.equal(observed, true);
      assert.equal(value.code ?? value.validation, first === 'success' ? 'valid_empty' : first);
    });
  }
}

for (const phase of ['constructor', 'error', 'message']) for (const code of ['PAUSED', 'CANCELLED', 'STORAGE_ERROR']) {
  test('RF2c Worker ' + phase + ' setup failure with ' + code, async t => {
    const interrupt = control => {
      control.abort(code === 'CANCELLED' ? undefined : fault('PAUSED'));
      throw code === 'STORAGE_ERROR' ? fault(code) : new Error('private setup detail');
    };
    const { result, released } = setup(t, {
      construct: control => { if (phase === 'constructor') interrupt(control); },
      listen: (name, control) => { if (name === phase) interrupt(control); },
    });
    const failure = await result;
    released();
    assert.equal(failure.code, code);
    assert.doesNotMatch(failure.message, /private/);
  });
}

for (const first of ['success', 'CANCELLED', 'CONTENT_INVALID']) {
  test('RF2c Worker storage failure during termination after ' + first, async t => {
    const { worker, result, control, released } = setup(t, { terminate: async () => { throw fault('STORAGE_ERROR'); } });
    if (first === 'CANCELLED') control.abort();
    else worker.emit('message', first === 'success' ? success : { ok: false, code: first });
    const error = await result;
    released();
    assert.equal(error.code, 'STORAGE_ERROR');
    assert.deepEqual(error.cause.errors.map(e => e.code), [...(first === 'success' ? [] : [first]), 'STORAGE_ERROR']);
  });
}

// Exercise the actual Worker and its readable streams. Keep it alive until
// the parent injects the output error, then require native teardown.
for (const output of ['stdout', 'stderr']) {
  test('RF2c Worker native ' + output + ' error joins the thread before rejection', async t => {
    const Original = threads.Worker;
    let worker;
    threads.Worker = class extends Original {
      constructor(...args) { super(...args); worker = this; }
    };
    syncBuiltinESMExports();
    t.after(() => { threads.Worker = Original; syncBuiltinESMExports(); });
    const entry = {
      binding: { id: 'mixed-pages', version: '1.0.0' },
      code: "export default {api_version:'1',id:'mixed-pages',version:'1.0.0',parse(){return new Promise(() => {})}}",
    };
    const result = parsePlugin(page, adapter, entry, t.signal).catch(error => error);
    const stream = worker[output];
    let escaped;
    try { stream.emit('error', new Error('private output failure')); }
    catch (error) { escaped = error; }
    const failure = await result;
    assert.equal(worker.threadId, -1);
    assert.equal(escaped, undefined);
    assert.equal(failure.code, 'PARSE_ERROR');
    assert.equal(stream.listenerCount('error'), 0);
  });
}

// Advance elapsed time without running timers, as when a stream of resolved
// promises or a busy parent thread delays the timers phase of the event loop.
function clock(t) {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => 100 + elapsed);
  return ms => { elapsed = ms; };
}

for (const phase of ['headers', 'reader', 'chunk', 'eof']) for (const ms of [1999, 2000, 2001]) {
  test('RF2c elapsed HTTP ' + phase + ' at ' + ms, async t => {
    const advance = clock(t), trace = [];
    const at = point => { if (phase === point) advance(ms); };
    let read = false;
    const b = backend(t, async () => {
      at('headers');
      return { status: 200, headers: new Headers(), body: {
        async cancel() { trace.push('body'); },
        getReader() {
          at('reader');
          return {
            async read() {
              if (read) { trace.push('eof'); at('eof'); return { done: true }; }
              read = true; trace.push('chunk'); at('chunk');
              return { done: false, value: Buffer.from('ok') };
            },
            async cancel() { trace.push('cancel'); },
            releaseLock() { trace.push('unlock'); },
          };
        },
      } };
    });
    const result = await b.fetch(url, t.signal, false).catch(e => e);
    if (ms < 2000) {
      assert.equal(result.text, 'ok');
      assert.deepEqual(trace, ['chunk', 'eof', 'unlock']);
    } else {
      assert.equal(result.code, 'TIMEOUT');
      assert.equal(result.stage, 'http');
      assert.equal(result.retryable, true);
      assert.deepEqual(trace, {
        headers: ['body'], reader: ['cancel', 'unlock'], chunk: ['chunk', 'cancel', 'unlock'],
        eof: ['chunk', 'eof', 'unlock'],
      }[phase]);
    }
    assert.equal(b.network_requests, 1);
  });
}

for (const status of [401, 429]) {
  test('RF2c elapsed HTTP keeps late status ' + status, async t => {
    const advance = clock(t);
    let cancelled = 0;
    const b = backend(t, async () => {
      advance(2100);
      return { status, headers: new Headers({ 'retry-after': '30', 'set-cookie': 'a=1' }),
        body: { async cancel() { cancelled++; } } };
    });
    const result = await b.fetch(url, t.signal);
    assert.equal(result.status, status);
    assert.equal(await b.cookieJar.getCookieString(url), 'a=1');
    assert.equal(cancelled, 1);
  });
}

test('RF2c elapsed HTTP redirects cannot restart the transport clock', async t => {
  const advance = clock(t);
  const b = backend(t, async () => {
    if (b.network_requests === 1) {
      advance(1200);
      return new Response('redirect', { status: 302, headers: { location: '/next' } });
    }
    advance(2000);
    return new Response('late');
  });
  await assert.rejects(b.fetch(url, t.signal, false), { code: 'TIMEOUT', stage: 'http', retryable: true });
  assert.equal(b.network_requests, 2);
});

for (const stop of ['PAUSED', 'CANCELLED', 'STORAGE_ERROR']) {
  test('RF2c elapsed HTTP read preserves ' + stop, async t => {
    const advance = clock(t), control = new AbortController();
    const b = backend(t, async () => ({
      status: 200, headers: new Headers(), body: { getReader: () => ({
        async read() { advance(2000); control.abort(fault(stop)); return { done: true }; },
        async cancel() {}, releaseLock() {},
      }) },
    }));
    await assert.rejects(b.fetch(url, control.signal, false), { code: stop });
  });
}

for (const phase of ['construct', 'listen', 'message', 'validation']) for (const ms of [1999, 2000, 2001]) {
  test('RF2c elapsed Worker ' + phase + ' at ' + ms, async t => {
    const advance = clock(t);
    const at = point => { if (phase === point) advance(ms); };
    const { worker, result, released } = setup(t, {
      construct() { at('construct'); },
      listen(event) { if (event === 'exit') at('listen'); },
      terminate() { advance(4000); },
    });
    let parsed = false;
    const parse = JSON.parse;
    t.mock.method(JSON, 'parse', function (text, ...rest) {
      if (text === success.text) { parsed = true; at('validation'); }
      return parse(text, ...rest);
    });
    at('message');
    worker.emit('message', success);
    const value = await result;
    released();
    if (ms < 2000) assert.equal(value.validation, 'valid_empty');
    else {
      assert.equal(value.code, 'TIMEOUT');
      assert.equal(value.stage, 'adapter');
      assert.equal(value.retryable, false);
    }
    assert.equal(parsed, ms < 2000 || phase === 'validation');
  });
}

test('RF2c elapsed Worker timer uses only the time left after startup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = clock(t);
  const { worker, result, released } = setup(t, { construct() { advance(1750); } });
  t.mock.timers.tick(250);
  worker.emit('message', success);
  assert.equal((await result).code, 'TIMEOUT');
  released();
});

test('RF2c elapsed Worker terminates immediately when setup consumes the budget', async t => {
  const advance = clock(t);
  let terminated = false;
  const { worker, result, released } = setup(t, {
    construct() { advance(2000); }, terminate() { terminated = true; },
  });
  await tick();
  const stopped = terminated;
  worker.emit('message', success);
  const failure = await result;
  released();
  assert.equal(stopped, true);
  assert.equal(failure.code, 'TIMEOUT');
});

for (const stop of ['PAUSED', 'CANCELLED', 'STORAGE_ERROR']) {
  test('RF2c elapsed Worker stop at startup keeps ' + stop, async t => {
    const advance = clock(t);
    const { result, released } = setup(t, { construct(control) {
      advance(2100); control.abort(fault(stop));
    } });
    assert.equal((await result).code, stop);
    released();
  });
}

for (const event of ['invalid', 'CONTENT_INVALID', 'BUDGET_EXCEEDED', 'error', 'exit', 'messageerror']) {
  test('RF2c elapsed Worker late ' + event + ' cannot replace the timeout', async t => {
    const advance = clock(t);
    const { worker, result, released } = setup(t);
    advance(2000);
    if (event === 'invalid') worker.emit('message', { ok: true, text: 'bad json' });
    else if (event.includes('_')) worker.emit('message', { ok: false, code: event });
    else worker.emit(event, new Error('private detail'));
    assert.equal((await result).code, 'TIMEOUT');
    released();
  });
}

// Node delivers Worker messages and buffered standard streams independently.
// Use real writes so a later chunk can still be queued when parse returns.
for (const [name, writes, oversized] of [
  ['stdout at limit', "process.stdout.write('a'.repeat(32768));process.stdout.write('b'.repeat(32768));", false],
  ['stdout one over', "process.stdout.write('a'.repeat(32768));process.stdout.write('b'.repeat(32769));", true],
  ['stderr one over', "process.stderr.write('a'.repeat(32768));process.stderr.cork();process.stderr.write('b'.repeat(32769));", true],
  ['mixed at limit', "for(let i=0;i<32;i++){console.log('a'.repeat(1023));console.error('b'.repeat(1023))}", false],
  ['mixed one over', "for(let i=0;i<32;i++){console.log('a'.repeat(1023));console.error('b'.repeat(1023))}process.stderr.write('x');", true],
  ['many small writes', "for(let i=0;i<128;i++)console.log('a'.repeat(512));", true],
  ['UTF-8 bytes', "console.log('字'.repeat(11000));console.log('字'.repeat(11000));", true],
  ['queued during import', "console.log('b'.repeat(33000));", true],
  ['corked at limit', "process.stdout.cork();process.stdout.write('a'.repeat(65536));", false],
  ['corked one over', "process.stdout.cork();process.stdout.write('a'.repeat(65537));", true],
  ['already ended', "process.stderr.end('done');", false],
]) {
  test('RF2c buffered Worker ' + name, async t => {
    const preamble = name === 'queued during import' ? "console.log('a'.repeat(33000));" : '';
    const entry = { binding: { id: 'mixed-pages', version: '1.0.0' },
      code: preamble + moduleCode(writes + 'return ' + validResult) };
    const initial = getEventListeners(t.signal, 'abort');
    const work = parsePlugin(page, adapter, entry, t.signal);
    if (oversized) await assert.rejects(work, { code: 'PARSE_ERROR', stage: 'adapter', retryable: false });
    else assert.equal((await work).records[0].id, 'one');
    assert.deepEqual(getEventListeners(t.signal, 'abort'), initial);
  });
}

// An ordinary header accessor failure must not turn a definite 401/429
// into a transient request. The two header reads remain independent.
for (const status of [401, 429]) for (const cut of ['retry', 'cookies', 'both']) {
  for (const release of ['ok', 'ordinary', 'storage']) {
    test('RF2c buffered HTTP ' + status + ' broken ' + cut + ' release ' + release, async t => {
      const limits = [];
      let cancels = 0;
      const fail = () => { throw new Error('private header detail'); };
      const b = backend(t, async () => ({
        status, headers: {
          get: () => cut === 'cookies' ? '17' : fail(),
          getSetCookie: () => cut === 'retry' ? ['color=blue; Path=/'] : fail(),
        },
        body: { async cancel() {
          cancels++;
          if (release === 'ordinary') fail();
          if (release === 'storage') throw fault('STORAGE_ERROR');
        } },
      }));
      b.paceState = { get: () => 0, set() {}, limited: ms => limits.push(ms) };
      const work = b.fetch(url, t.signal);
      if (release === 'storage') await assert.rejects(work, { code: 'STORAGE_ERROR' });
      else {
        const response = await work;
        assert.equal(response.status, status);
        const error = statusError(response);
        assert.equal(error.code, status === 401 ? 'AUTH_REQUIRED' : 'RATE_LIMITED');
        assert.equal(error.retry_after_ms, status === 429 && cut === 'cookies' ? 17000 : null);
        assert.deepEqual(error.cause.errors.map(e => e.code),
          [error.code, ...Array((cut === 'both' ? 2 : 1) + Number(release === 'ordinary')).fill('INTERNAL_ERROR')]);
        assert.doesNotMatch(JSON.stringify([response, error.cause.errors]), /private/);
      }
      assert.deepEqual(limits, status === 429 ? [cut === 'cookies' ? 17000 : null] : []);
      assert.equal(await b.cookieJar.getCookieString(url), cut === 'retry' ? 'color=blue' : '');
      assert.equal(cancels, 1);
      assert.equal(b.network_requests, 1);
    });
  }
}

for (const status of [200, 302, 401, 429]) for (const classified of [false, true]) {
  test('RF2c buffered HTTP cookie write fails after expiry ' + status + ' classified=' + classified, async t => {
    let releases = 0;
    const updates = [];
    const b = backend(t, async () => ({
      status, headers: new Headers([['set-cookie', 'color=; Max-Age=0; Path=/'], ['set-cookie', 'new=1; Path=/']]),
      body: { async cancel() { releases++; } },
    }));
    b.sessionHeaders = value => updates.push(value);
    const put = b.cookieJar.setCookie.bind(b.cookieJar);
    await put('color=blue; Path=/', url);
    b.cookieJar.setCookie = async (value, ...rest) => {
      if (value.startsWith('new=')) throw classified ? fault('STORAGE_ERROR') : new Error('private cookie detail');
      return put(value, ...rest);
    };
    const err = await b.fetch(url, t.signal).catch(e => e);
    assert.equal(err.code, 'STORAGE_ERROR');
    assert.equal(err.retryable, false);
    if (classified) assert.equal(err.stage, 'fixture');
    assert.doesNotMatch(err.message, /private/);
    assert.deepEqual(updates, [status]);
    assert.equal(await b.cookieJar.getCookieString(url), '');
    assert.equal(releases, 1);
    assert.equal(b.network_requests, 1);
  });
}

for (const status of [200, 302]) {
  test('RF2c buffered HTTP normal response still rejects unreadable headers ' + status, async t => {
    const response = new Response('ok', { status, headers: { location: '/next' } });
    t.mock.method(response.headers, 'getSetCookie', () => { throw new Error('private detail'); });
    const b = backend(t, async () => response);
    await assert.rejects(b.fetch(url, t.signal), { code: 'NETWORK_ERROR', retryable: true });
    assert.equal(b.network_requests, 1);
    assert.equal(response.bodyUsed, true);
    assert.equal(response.body.locked, false);
  });
}

// One failure while retiring a hop must neither strand later cancellations
// nor replace the response or stream failure with a retryable network error.
for (const [kind, status, code] of [
  ['success', 200], ['auth', 401, 'AUTH_REQUIRED'], ['limited', 429, 'RATE_LIMITED'],
  ['redirect', 302], ['size', 200, 'CONTENT_TOO_LARGE'],
]) for (const storage of ['none', 'stream', 'transfer', 'both']) {
  test('RF2c transfer release ' + kind + ' storage ' + storage, async t => {
    const trace = [];
    const stream = () => {
      trace.push('stream');
      if (storage === 'stream' || storage === 'both') throw fault('STORAGE_ERROR');
    };
    const b = backend(t, async () => {
      const owner = b.proxy.exchanges.get(new URL(url).origin);
      owner.pending.add(() => { trace.push('first'); throw new Error('private socket detail'); });
      owner.pending.add(() => {
        trace.push('second');
        if (storage === 'transfer' || storage === 'both') throw fault('STORAGE_ERROR');
      });
      owner.pending.add(() => trace.push('last'));
      return {
        status, headers: new Headers({ 'retry-after': '13', location: '/next' }),
        body: { cancel: stream, getReader: () => ({
          async read() { return kind === 'size' ? { done: false, value: Buffer.from('abc') } : { done: true }; },
          cancel: stream, releaseLock: kind === 'size' ? () => trace.push('unlock') : stream,
        }) },
      };
    });
    const result = await b.fetch(url, t.signal, false, 2).then(page => {
      assert.equal(page.status, status);
      return statusError(page);
    }, error => error);
    const expected = storage === 'none' ? code ?? 'INTERNAL_ERROR' : 'STORAGE_ERROR';
    assert.equal(result.code, expected);
    assert.equal(result.retryable, expected === 'RATE_LIMITED');
    assert.equal(result.retry_after_ms, expected === 'RATE_LIMITED' ? 13000 : null);
    assert.deepEqual(result.cause.errors.map(e => e.code), [
      ...(code ? [code] : []),
      ...(['stream', 'both'].includes(storage) ? ['STORAGE_ERROR'] : []),
      ['transfer', 'both'].includes(storage) ? 'STORAGE_ERROR' : 'INTERNAL_ERROR',
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private socket/);
    assert.deepEqual(trace, ['stream', ...(kind === 'size' ? ['unlock'] : []), 'first', 'second', 'last']);
    assert.equal(b.network_requests, 1);
  });
}

for (const stop of ['CANCELLED', 'PAUSED', 'close']) for (const storage of [false, true]) {
  test('RF2c transfer abort ' + stop + ' storage ' + storage, async t => {
    const control = new AbortController(), entered = Promise.withResolvers(), gate = Promise.withResolvers();
    const trace = [];
    const b = backend(t, async () => {
      const owner = b.proxy.exchanges.get(new URL(url).origin);
      owner.pending.add(() => { trace.push('first'); throw new Error('private socket detail'); });
      owner.pending.add(() => { trace.push('second'); if (storage) throw fault('STORAGE_ERROR'); });
      return { status: 200, headers: new Headers(), body: { getReader: () => ({
        read() { entered.resolve(); return gate.promise; },
        async cancel() { trace.push('cancel'); gate.resolve({ done: true }); },
        releaseLock() { trace.push('unlock'); },
      }) } };
    });
    const work = b.fetch(url, control.signal, false).catch(e => e);
    await entered.promise;
    const closing = stop === 'close' ? b.close() : control.abort(fault(stop));
    const result = await work;
    await closing;
    const reason = stop === 'close' ? 'CANCELLED' : stop;
    assert.equal(result.code, storage ? 'STORAGE_ERROR' : reason);
    assert.deepEqual(result.cause.errors.map(e => e.code), [reason, storage ? 'STORAGE_ERROR' : 'INTERNAL_ERROR']);
    assert.deepEqual(trace, ['first', 'second', 'cancel', 'unlock']);
  });
}

test('RF2c transfer discards a failed extra listener and reuses its healthy replacement', async t => {
  const b = backend(t, () => assert.fail('primary occupied'));
  const held = b.proxy.openExchange(new URL(url), t.signal);
  const proxies = [];
  b.createClient = proxy => {
    proxies.push(proxy);
    return { fetch: async () => {
      if (proxies.length === 1) {
        proxy.exchanges.get(new URL(url).origin).pending.add(() => { throw new Error('socket'); });
      }
      return new Response('ok');
    } };
  };
  try {
    await assert.rejects(b.fetch(url, t.signal, false), { code: 'INTERNAL_ERROR', retryable: false });
    assert.equal(proxies[0].server.listening, false);
    assert.equal(b.proxies.size, 1);
    assert.equal(b.idle.length, 0);
    for (let i = 0; i < 2; i++) assert.equal((await b.fetch(url, t.signal, false)).text, 'ok');
    assert.equal(proxies.length, 2);
    assert.equal(b.idle.length, 1);
    assert.equal(b.idle[0].proxy, proxies[1]);
  } finally { held.close(); }
});

// A rejected operation can reach the microtask queue before an overdue timer,
// just like a successful read. Time spent on subsequent cleanup is different.
for (const phase of ['prepare', 'admit', 'headers', 'location', 'after EOF']) {
  for (const ms of [1999, 2000, 2001]) {
    test('RF2c active budget ' + phase + ' at ' + ms, async t => {
      const advance = clock(t), released = [];
      const fail = () => { advance(ms); throw new Error('private diagnostic'); };
      const b = backend(t, async () => ({
        status: phase === 'location' ? 302 : 200,
        headers: { getSetCookie: phase === 'headers' ? fail : () => [], get: fail },
        body: {
          async cancel() { released.push('cancel'); advance(3000); },
          getReader: () => ({
            read: async () => ({ done: true }),
            releaseLock() { released.push('unlock'); advance(3000); },
          }),
        },
      }));
      if (phase === 'prepare') b.cookieJar.getCookieString = async () => fail();
      if (phase === 'admit') b.onRequest = fail;
      const beforeDispatch = phase === 'prepare' || phase === 'admit';
      const code = ms >= 2000 && phase !== 'after EOF' ? 'TIMEOUT' : 'NETWORK_ERROR';
      await assert.rejects(b.fetch(url, t.signal), { code, stage: 'http', retryable: true });
      assert.equal(b.network_requests, beforeDispatch ? 0 : 1);
      assert.deepEqual(released, beforeDispatch ? [] : [phase === 'after EOF' ? 'unlock' : 'cancel']);
    });
  }
}

// Force a second transport for this origin. Its failed startup and the
// subsequent rollback have separate outcomes, even if both cross the deadline.
for (const ms of [1999, 2000, 2001]) for (const cleanup of ['ordinary', 'storage', 'pause']) {
  test('RF2c active budget rollback ' + cleanup + ' at ' + ms, async t => {
    const advance = clock(t), control = new AbortController();
    const b = new ImpitBackend(config);
    const held = b.proxy.openExchange(new URL(url), t.signal);
    const register = b.registerProxy.bind(b);
    let closes = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    b.registerProxy = () => {
      const proxy = register();
      proxy.start = async () => { advance(ms); throw new Error('private startup'); };
      proxy.close = async () => {
        closes++;
        advance(3000);
        t.mock.timers.tick(3000);
        if (cleanup === 'pause') { control.abort(fault('PAUSED')); return; }
        if (cleanup === 'storage') throw fault('STORAGE_ERROR');
        throw new Error('private rollback');
      };
      return proxy;
    };
    try {
      const error = await b.fetch(url, control.signal, false).catch(e => e);
      const first = ms < 2000 ? 'NETWORK_ERROR' : 'TIMEOUT';
      assert.equal(error.code, cleanup === 'pause' ? 'PAUSED' : cleanup === 'storage' ? 'STORAGE_ERROR' : first);
      if (cleanup !== 'pause') {
        assert.deepEqual(error.cause.errors.map(e => e.code), [first, cleanup === 'storage' ? 'STORAGE_ERROR' : 'INTERNAL_ERROR']);
        assert.doesNotMatch(JSON.stringify(error.cause.errors), /private/);
      }
      assert.equal(b.network_requests, 0);
      assert.equal(b.operations.size, 0);
      assert.equal(b.idle.length, 0);
    } finally {
      held.close();
      if (cleanup === 'pause') await b.close();
      else await assert.rejects(b.close(), { code: cleanup === 'storage' ? 'STORAGE_ERROR' : 'INTERNAL_ERROR' });
      assert.equal(closes, 1);
    }
  });
}

for (const phase of ['fetch', 'reject', 'reader', 'first read', 'next read']) {
  for (const ms of [1999, 2000, 2001]) {
    test('RF2c failure deadline HTTP ' + phase + ' at ' + ms, async t => {
      const advance = clock(t), trace = [];
      const fail = () => { advance(ms); throw new Error('private transport detail'); };
      const b = backend(t, () => {
        if (phase === 'fetch') fail();
        if (phase === 'reject') return Promise.resolve().then(fail);
        return Promise.resolve({ status: 200, headers: new Headers(), body: {
          cancel() { trace.push('body'); advance(3000); },
          getReader() {
            if (phase === 'reader') fail();
            return {
              async read() {
                trace.push('read');
                if (phase === 'next read' && trace.length === 1) return { done: false, value: Buffer.from('a') };
                fail();
              },
              cancel() { trace.push('cancel'); advance(3000); },
              releaseLock() { trace.push('unlock'); },
            };
          },
        } });
      });
      const result = await b.fetch(url, t.signal, false).catch(e => e);
      assert.equal(result.code, ms < 2000 ? 'NETWORK_ERROR' : 'TIMEOUT');
      assert.equal(result.stage, 'http');
      assert.equal(result.retryable, true);
      assert.doesNotMatch(result.message, /private/);
      assert.equal(b.network_requests, 1);
      assert.deepEqual(trace, {
        fetch: [], reject: [], reader: ['body'], 'first read': ['read', 'cancel', 'unlock'],
        'next read': ['read', 'read', 'cancel', 'unlock'],
      }[phase]);
    });
  }
}

for (const phase of ['construct', 'error', 'message']) for (const ms of [1999, 2000, 2001]) {
  test('RF2c failure deadline Worker ' + phase + ' at ' + ms, async t => {
    const advance = clock(t);
    const fail = name => {
      if (phase === name) { advance(ms); throw new Error('private setup detail'); }
    };
    const { result, released } = setup(t, {
      construct() { fail('construct'); }, listen: fail, terminate() { advance(3000); },
    });
    const error = await result;
    released();
    assert.equal(error.code, ms < 2000 ? 'INTERNAL_ERROR' : 'TIMEOUT');
    assert.equal(error.stage, ms < 2000 ? 'runtime' : 'adapter');
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message, /private/);
  });
}

for (const stop of ['CANCELLED', 'PAUSED', 'STORAGE_ERROR']) {
  test('RF2c failure deadline HTTP keeps ' + stop, async t => {
    const advance = clock(t), controller = new AbortController();
    const b = backend(t, async () => {
      advance(2100);
      if (stop === 'STORAGE_ERROR') throw fault(stop);
      controller.abort(fault(stop));
      throw new Error('late failure');
    });
    await assert.rejects(b.fetch(url, controller.signal, false), { code: stop });
  });
  test('RF2c failure deadline Worker keeps ' + stop, async t => {
    const advance = clock(t);
    const { result, released } = setup(t, { construct(controller) {
      advance(2100);
      if (stop === 'STORAGE_ERROR') throw fault(stop);
      controller.abort(fault(stop));
      throw new Error('late failure');
    } });
    assert.equal((await result).code, stop);
    released();
  });
}

for (const code of ['INTERNAL_ERROR', 'STORAGE_ERROR']) {
  test('RF2c failure deadline HTTP joins ' + code + ' during stream release', async t => {
    const advance = clock(t);
    let unlocked = 0;
    const b = backend(t, async () => ({
      status: 200, headers: new Headers(), body: { getReader: () => ({
        async read() { advance(2000); throw new Error('read'); },
        async cancel() { throw fault(code); },
        releaseLock() { unlocked++; },
      }) },
    }));
    const error = await b.fetch(url, t.signal, false).catch(e => e);
    assert.equal(error.code, code === 'STORAGE_ERROR' ? code : 'TIMEOUT');
    assert.deepEqual(error.cause.errors.map(e => e.code), ['TIMEOUT', code]);
    assert.equal(unlocked, 1);
  });
  test('RF2c failure deadline Worker joins ' + code + ' during termination', async t => {
    const advance = clock(t);
    const { result, released } = setup(t, {
      listen(name) { if (name === 'message') { advance(2000); throw new Error('setup'); } },
      terminate() { throw fault(code); },
    });
    const error = await result;
    released();
    assert.equal(error.code, code === 'STORAGE_ERROR' ? code : 'TIMEOUT');
    assert.deepEqual(error.cause.errors.map(e => e.code), ['TIMEOUT', code === 'STORAGE_ERROR' ? code : 'PARSE_ERROR']);
  });
}

test('RF2c failure deadline does not time decoding after timely EOF', async t => {
  const advance = clock(t);
  const b = backend(t, async () => {
    const response = new Response(Uint8Array.of(255));
    const get = response.headers.get.bind(response.headers);
    response.headers.get = name => { if (name === 'content-type') advance(2100); return get(name); };
    return response;
  });
  await assert.rejects(b.fetch(url, t.signal, false), { code: 'PARSE_ERROR', retryable: false });
});

test('RF2c failure deadline keeps a size rejection decided on a timely chunk', async t => {
  // The chunk passed its elapsed check. The caller may resume a microtask
  // later, after the clock has crossed the deadline.
  let reading = false, checks = 0;
  t.mock.method(performance, 'now', () => !reading ? 0 : checks++ === 0 ? 1999 : 2000);
  const b = backend(t, async () => ({
    status: 200, headers: new Headers(), body: { getReader: () => ({
      async read() { reading = true; return { done: false, value: Buffer.from('abc') }; },
      async cancel() {}, releaseLock() {},
    }) },
  }));
  await assert.rejects(b.fetch(url, t.signal, false, 2), { code: 'CONTENT_TOO_LARGE', retryable: false });
});

test('RF2c failure deadline preserves the proxy decision on transport rejection', async t => {
  const advance = clock(t);
  const b = backend(t, async () => {
    b.proxy.last_error = fault('POLICY_DENIED');
    advance(2100);
    throw new Error('transport failed');
  });
  await assert.rejects(b.fetch(url, t.signal, false), { code: 'POLICY_DENIED', retryable: false });
});

// Hold the upstream body open without writing even one byte. A proxy that
// buffers the headers until the first write turns these responses into timeouts.
async function heldBody(t, status, headers = {}, robots = false) {
  const hits = [], closed = Promise.withResolvers();
  let upstream;
  const server = createServer((req, res) => {
    hits.push([req.url, req.headers.cookie]);
    if (req.url === '/dest') { res.end('ok'); return; }
    upstream = res;
    res.once('close', () => closed.resolve());
    res.writeHead(status, { 'set-cookie': 'color=blue; Path=/', ...headers });
    res.flushHeaders();
  });
  const b = new ImpitBackend(validateConfig(source({
    respect_robots_txt: robots, limits: { min_interval_ms: 0, http_timeout_ms: 1000 },
  })));
  t.after(async () => {
    try { await b.close(); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    assert.equal(b.proxy.sockets.size, 0);
    assert.equal(b.proxy.exchanges?.size ?? 0, 0);
    assert.equal(b.operations.size, 0);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await b.start();
  const target = 'http://127.0.0.1:' + server.address().port + '/page';
  return { b, target, hits, closed: closed.promise, sendBody: () => upstream.end('later') };
}

for (const status of [401, 429]) {
  for (const framing of ['chunked', 'fixed']) {
    test('RF2c held body ' + status + ' ' + framing, { timeout: 5000 }, async t => {
      const { b, target, hits, closed } = await heldBody(t, status, {
        'retry-after': '17', ...(framing === 'fixed' ? { 'content-length': '42' } : {}),
      });
      const page = await b.fetch(target, t.signal);
      const error = statusError(page);
      assert.equal(page.status, status);
      assert.equal(error.code, status === 401 ? 'AUTH_REQUIRED' : 'RATE_LIMITED');
      assert.equal(error.retry_after_ms, status === 429 ? 17000 : null);
      assert.equal(await b.cookieJar.getCookieString(target), 'color=blue');
      assert.deepEqual(hits, [['/page', undefined]]);
      await closed;
    });
  }
  test('RF2c held body robots ' + status, { timeout: 5000 }, async t => {
    const { b, target, hits, closed } = await heldBody(t, status, { 'retry-after': '17' }, true);
    await assert.rejects(b.fetch(target, t.signal), {
      code: status === 401 ? 'AUTH_REQUIRED' : 'RATE_LIMITED', retry_after_ms: status === 429 ? 17000 : null,
    });
    assert.deepEqual(hits, [['/robots.txt', undefined]]);
    assert.equal(await b.cookieJar.getCookieString(target), '');
    await closed;
  });
}

for (const status of [301, 302, 303, 307, 308]) {
  test('RF2c held body redirect ' + status, { timeout: 5000 }, async t => {
    const { b, target, hits, closed } = await heldBody(t, status, { location: '/dest' });
    const page = await b.fetch(target, t.signal);
    assert.equal(page.text, 'ok');
    assert.deepEqual(hits, [['/page', undefined], ['/dest', 'color=blue']]);
    await closed;
  });
}

test('RF2c held body redirect without Location', { timeout: 5000 }, async t => {
  const { b, target, hits, closed } = await heldBody(t, 302);
  await assert.rejects(b.fetch(target, t.signal), { code: 'CONTENT_INVALID' });
  assert.equal(hits.length, 1);
  await closed;
});

for (const status of [200, 503]) {
  test('RF2c held body still reads delayed data for ' + status, { timeout: 5000 }, async t => {
    const { b, target, sendBody, closed } = await heldBody(t, status);
    // Only send the body once the backend has processed its headers.
    const store = b.cookieJar.setCookie.bind(b.cookieJar);
    b.cookieJar.setCookie = async (...args) => {
      const cookie = await store(...args);
      sendBody();
      return cookie;
    };
    const page = await b.fetch(target, t.signal);
    assert.equal(page.status, status);
    assert.equal(page.text, 'later');
    await closed;
  });
}

test('RF2c held body still times out on an unfinished 200 after saving cookies', { timeout: 5000 }, async t => {
  const { b, target, closed } = await heldBody(t, 200);
  await assert.rejects(b.fetch(target, t.signal), { code: 'TIMEOUT', retryable: true });
  assert.equal(await b.cookieJar.getCookieString(target), 'color=blue');
  await closed;
});

// The proxy's local 502 is a transport signal. Only an origin that sent
// response headers can supply an HTTP status for the page result.
async function disconnectSite(t) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('content-type', 'text/html');
    if (req.url === '/ok') { res.end('<h1>ok</h1>'); return; }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/drop' }).end(); return; }
    if (req.url === '/gateway') { res.writeHead(502).end('upstream'); return; }
    if (req.url === '/retry' && hits.length > 1) { res.end('<h1>retried</h1>'); return; }
    res.destroy();
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port, hits };
}

for (const path of ['/drop', '/redirect', '/robots.txt']) {
  test('RF2c upstream disconnect before headers on ' + path, { timeout: 5000 }, async t => {
    const { origin, hits } = await disconnectSite(t);
    const robots = path === '/robots.txt';
    const b = new ImpitBackend(validateConfig(source({ respect_robots_txt: robots })));
    t.after(() => b.close());
    await b.start();
    await assert.rejects(b.fetch(origin + (robots ? '/ok' : path), t.signal),
      { code: 'NETWORK_ERROR', stage: 'proxy', retryable: true });
    assert.deepEqual(hits, path === '/redirect' ? [path, '/drop'] : [path]);
    assert.equal(b.network_requests, hits.length);
    assert.equal(b.proxy.last_error, null);
    assert.equal((await b.fetch(origin + '/ok', t.signal, false)).status, 200);
  });
}

for (const first of ['/drop', '/gateway']) {
  test('RF2c upstream disconnect isolated from a real 502, first ' + first, { timeout: 5000 }, async t => {
    const { origin, hits } = await disconnectSite(t);
    const b = new ImpitBackend(config);
    t.after(() => b.close());
    await b.start();
    const paths = [first, first === '/drop' ? '/gateway' : '/drop'];
    const results = await Promise.allSettled(paths.map(path => b.fetch(origin + path, t.signal)));
    const bad = results[paths.indexOf('/drop')], gateway = results[paths.indexOf('/gateway')];
    assert.equal(bad.status, 'rejected');
    assert.equal(bad.reason.code, 'NETWORK_ERROR');
    assert.equal(gateway.status, 'fulfilled');
    assert.equal(gateway.value.status, 502);
    assert.equal(gateway.value.text, 'upstream');
    assert.equal(statusError(gateway.value).code, 'HTTP_ERROR');
    assert.deepEqual(hits.sort(), ['/drop', '/gateway']);
    assert.equal(b.network_requests, 2);
    assert.equal(b.operations.size, 0);
  });
}

for (const path of ['/drop', '/gateway', '/retry']) {
  test('RF2c upstream disconnect in the run journal on ' + path, { timeout: 15000 }, async t => {
    const { origin, hits } = await disconnectSite(t);
    const data_dir = await mkdtemp(join(tmpdir(), 'collector-disconnect-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const retry = path === '/retry', gateway = path === '/gateway';
    const src = source({ respect_robots_txt: false, limits: {
      min_interval_ms: 0, max_attempts_per_request: 2, retry_transient_errors: retry, retry_base_ms: 1,
    } });
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [origin + path] };
    const events = await Array.fromAsync(collect(request, { source: src, data_dir }));
    const page = events.find(e => e.type === 'page_result').data;
    const attempts = events.filter(e => e.type === 'attempt_result').map(e => e.data.error?.code);
    assert.deepEqual(attempts, retry ? ['NETWORK_ERROR', undefined] : [gateway ? 'HTTP_ERROR' : 'NETWORK_ERROR']);
    assert.deepEqual(hits, retry ? [path, path] : [path]);
    assert.equal(page.http_status, retry ? 200 : gateway ? 502 : null);
    assert.equal(page.final_url, path === '/drop' ? null : origin + path);
    const summary = await readRun(events.at(-1).run_id, { data_dir });
    assert.deepEqual(summary, events.at(-1).data);
    assert.equal(summary.counts.attempts, hits.length);
    assert.equal(summary.counts.records, retry ? 1 : 0);
    assert.deepEqual(summary.errors, retry ? {} : gateway ? { HTTP_ERROR: 1 } : { NETWORK_ERROR: 1 });
  });
}

// The final status is known before a body stream fails. Never pass partial
// text to extraction or replace a non-retryable rejection with a network retry.
for (const status of [200, 300, 399, 403, 404, 410, 503]) {
  test('RF2c interrupted body in run journal for ' + status, { timeout: 15000 }, async t => {
    const hits = [];
    const server = createServer((req, res) => {
      hits.push(req.url);
      res.setHeader('content-type', 'text/html');
      if (hits.length > 1) { res.end('<h1>retried</h1>'); return; }
      res.writeHead(status, { 'content-length': '1024', connection: 'close' });
      res.end('<h1>partial</h1>');
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const data_dir = await mkdtemp(join(tmpdir(), 'collector-body-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const target = 'http://127.0.0.1:' + server.address().port + '/page';
    const src = source({ respect_robots_txt: false, limits: {
      min_interval_ms: 0, max_attempts_per_request: 2, retry_transient_errors: true, retry_base_ms: 1,
    } });
    const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [target] },
      { source: src, data_dir }));
    const retry = status === 200 || status === 503;
    const code = status === 200 ? 'NETWORK_ERROR' : status === 403 ? 'POLICY_DENIED' : 'HTTP_ERROR';
    const attempts = events.filter(e => e.type === 'attempt_result');
    assert.equal(attempts[0].data.error.code, code);
    assert.equal(attempts[0].data.error.retryable, retry);
    assert.deepEqual(hits, retry ? ['/page', '/page'] : ['/page']);
    assert.deepEqual(events.filter(e => e.type === 'record_committed').map(e => e.data.payload.title), retry ? ['retried'] : []);
    const page = events.find(e => e.type === 'page_result').data;
    assert.equal(page.http_status, retry ? 200 : status);
    assert.equal(page.final_url, target);
    const summary = await readRun(events.at(-1).run_id, { data_dir });
    assert.deepEqual(summary.errors, retry ? {} : { [code]: 1 });
    assert.equal(summary.counts.attempts, hits.length);
  });
}

// Only the first hop is a redirect. A Location on the final response must
// neither cause another request nor turn an HTTP rejection into a retry.
for (const status of [299, 300, 305, 306, 309, 399]) {
  test('RF2c terminal status after redirect ' + status, async t => {
    const hits = [];
    const b = backend(t, async input => {
      hits.push(input);
      if (input === url) return new Response('', { status: 302, headers: { location: '/final' } });
      return new Response(new ReadableStream({
        start(controller) { controller.error(new Error('interrupted')); },
      }), { status, headers: { location: '/unused' } });
    });
    const final = new URL('/final', url).href;
    const work = b.fetch(url, t.signal);
    if (status === 299) await assert.rejects(work, { code: 'NETWORK_ERROR', retryable: true });
    else {
      const page = await work;
      assert.equal(page.url, final);
      assert.equal(page.status, status);
      assert.equal(page.text, '');
      const error = statusError(page);
      assert.equal(error.code, 'HTTP_ERROR');
      assert.equal(error.retryable, false);
      assert.equal(error.cause.errors[1].code, 'NETWORK_ERROR');
    }
    assert.deepEqual(hits, [url, final]);
  });
}

for (const status of [403, 503]) for (const phase of ['reader', 'first read', 'next read']) {
  test('RF2c interrupted body keeps ' + status + ' at ' + phase, async t => {
    const trace = [];
    const fail = () => { throw new Error('private stream detail'); };
    const b = backend(t, async () => ({
      status, headers: new Headers({ 'content-type': 'text/html' }), body: {
        cancel() { trace.push('body'); fail(); },
        getReader() {
          if (phase === 'reader') fail();
          return {
            async read() {
              trace.push('read');
              if (phase === 'next read' && trace.length === 1)
                return { done: false, value: Buffer.from('<h1>partial</h1>') };
              fail();
            },
            async cancel() { trace.push('cancel'); fail(); },
            releaseLock() { trace.push('unlock'); },
          };
        },
      },
    }));
    const page = await b.fetch(url, t.signal);
    assert.equal(page.status, status);
    assert.equal(page.text, '');
    const error = statusError(page);
    assert.equal(error.code, status === 403 ? 'POLICY_DENIED' : 'HTTP_ERROR');
    assert.equal(error.retryable, status === 503);
    assert.deepEqual(error.cause.errors.map(e => e.code), [error.code, 'NETWORK_ERROR', 'INTERNAL_ERROR']);
    assert.doesNotMatch(JSON.stringify(error.cause.errors), /private/);
    assert.deepEqual(trace, phase === 'reader' ? ['body'] :
      [...(phase === 'next read' ? ['read'] : []), 'read', 'cancel', 'unlock']);
  });
}

for (const [kind, code] of [
  ['timeout', 'TIMEOUT'], ['certificate', 'TLS_ERROR'], ['classified', 'NETWORK_ERROR'],
  ['proxy', 'NETWORK_ERROR'], ['cancel', 'CANCELLED'], ['cleanup', 'STORAGE_ERROR'], ['limit', 'CONTENT_TOO_LARGE'],
  ['deadline', 'TIMEOUT'], ['pause on cancel', 'PAUSED'],
]) {
  test('RF2c interrupted body preserves ' + kind + ' on 403', async t => {
    const ctl = new AbortController();
    const advance = clock(t);
    const b = backend(t, async () => ({
      status: 403, headers: new Headers(), body: { getReader: () => ({
        async read() {
          if (kind === 'classified') throw fault(code);
          if (kind === 'proxy') b.proxy.last_error = fault(code);
          if (kind === 'cancel') ctl.abort();
          if (kind === 'deadline') advance(2000);
          if (kind === 'limit') return { done: false, value: Buffer.from('abc') };
          throw new Error(kind);
        },
        async cancel() {
          if (kind === 'cleanup') throw fault(code);
          if (kind === 'pause on cancel') ctl.abort(fault(code));
        },
        releaseLock() {},
      }) },
    }));
    await assert.rejects(b.fetch(url, ctl.signal, true, 2), { code });
  });
}

test('RF2c interrupted body fallback still inspects a complete 403', async t => {
  const b = backend(t, async () => new Response('<title>Just a moment</title>',
    { status: 403, headers: { 'content-type': 'text/html' } }));
  assert.equal(statusError(await b.fetch(url, t.signal)).code, 'BLOCKED');
});

test('RF2c interrupted body fallback excludes metadata failures after EOF', async t => {
  const b = backend(t, async () => {
    const response = new Response('done', { status: 403 });
    t.mock.method(response.headers, 'get', () => { throw new Error('metadata'); });
    return response;
  });
  await assert.rejects(b.fetch(url, t.signal), { code: 'NETWORK_ERROR' });
});

for (const status of [404, 410]) {
  test('RF2c interrupted body does not cache absent robots for ' + status, async t => {
    const hits = [];
    const b = new ImpitBackend(validateConfig(source({ respect_robots_txt: true })));
    t.after(() => b.close());
    b.client = { async fetch(input) {
      hits.push(input);
      return new Response(new ReadableStream({ start(c) { c.error(new Error('connection lost')); } }), { status });
    } };
    for (let i = 0; i < 2; i++) await assert.rejects(b.fetch(url, t.signal), { code: 'NETWORK_ERROR' });
    assert.deepEqual(hits, Array(2).fill('http://127.0.0.1/robots.txt'));
  });
}

// A completed rejection and its release failure both belong to the same hop.
// The normal caller would inspect the decoded page immediately after fetch.
function releaseFault(status, text, release) {
  const response = new Response(text, { status, headers: { 'content-type': 'text/html' } });
  const reader = response.body.getReader();
  return { status, headers: response.headers, body: { getReader: () => ({
    read: () => reader.read(),
    cancel: () => reader.cancel(),
    releaseLock() { reader.releaseLock(); release(); },
  }) } };
}

for (const [status, challenge, code] of [
  [403, false, 'POLICY_DENIED'], [404, false, 'HTTP_ERROR'], [503, false, 'HTTP_ERROR'],
  [200, true, 'BLOCKED'], [503, true, 'BLOCKED'], [200, false, null],
]) for (const cleanup of ['error', 'storage', 'pause']) {
  test('RF2c completed page ' + status + (challenge ? ' challenge ' : ' ordinary ') + cleanup, async t => {
    const control = new AbortController();
    const text = challenge ? '<title>Just a moment</title>' : '<h1>page</h1>';
    let releases = 0;
    const b = backend(t, async () => releaseFault(status, text, () => {
      releases++;
      if (cleanup === 'storage') throw fault('STORAGE_ERROR');
      if (cleanup === 'pause') control.abort(fault('PAUSED'));
      throw new Error('private release detail');
    }));
    const result = b.fetch(url, control.signal);
    if (cleanup === 'error' && code) {
      const page = await result;
      assert.equal(page.status, status);
      assert.equal(page.url, url);
      assert.equal(page.text, text);
      const error = statusError(page);
      assert.equal(error.code, code);
      assert.equal(error.retryable, status === 503 && !challenge);
      assert.deepEqual(error.cause.errors.map(e => e.code), [code, 'INTERNAL_ERROR']);
      assert.doesNotMatch(JSON.stringify(error.cause.errors), /private/);
    } else {
      const expected = cleanup === 'storage' ? 'STORAGE_ERROR' : cleanup === 'pause' ? 'PAUSED' : 'INTERNAL_ERROR';
      await assert.rejects(result, { code: expected });
    }
    assert.equal(releases, 1);
  });
}

for (const status of [404, 410]) {
  test('RF2c completed page failed release cannot cache absent robots ' + status, async t => {
    const hits = [];
    const b = new ImpitBackend(validateConfig(source({ respect_robots_txt: true })));
    t.after(() => b.close());
    b.client = { async fetch(input) {
      hits.push(input);
      return releaseFault(status, '', () => { throw new Error('release'); });
    } };
    for (let i = 0; i < 2; i++) await assert.rejects(b.fetch(url, t.signal), { code: 'INTERNAL_ERROR' });
    assert.deepEqual(hits, Array(2).fill('http://127.0.0.1/robots.txt'));
  });
}

for (const status of [403, 503]) {
  test('RF2c completed page keeps the run journal and retry decision for ' + status, { timeout: 15000 }, async t => {
    const hits = [];
    t.mock.method(ImpitBackend.prototype, 'start', async function () {
      this.client = { async fetch(input) {
        const path = new URL(input).pathname;
        hits.push(path);
        if (hits.length === 2) return releaseFault(status, 'rejected', () => { throw new Error('release'); });
        return new Response('<h1>' + path + '</h1>', { headers: { 'content-type': 'text/html' } });
      } };
    });
    const data_dir = await mkdtemp(join(tmpdir(), 'collector-release-'));
    t.after(() => rm(data_dir, { recursive: true, force: true }));
    const src = source({ respect_robots_txt: false, limits: {
      min_interval_ms: 0, max_attempts_per_request: 2, retry_transient_errors: true, retry_base_ms: 1,
    } });
    const seeds = ['first', 'second', 'third'].map(id => new URL(id, url).href);
    const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: seeds },
      { source: src, data_dir }));
    const retry = status === 503;
    const summary = await readRun(events.at(-1).run_id, { data_dir });
    assert.deepEqual(summary, events.at(-1).data);
    assert.deepEqual(hits, retry ? ['/first', '/second', '/second', '/third'] : ['/first', '/second', '/third']);
    assert.deepEqual(events.filter(e => e.type === 'record_committed').map(e => e.data.payload.title),
      retry ? ['/first', '/second', '/third'] : ['/first', '/third']);
    const second = events.filter(e => e.type === 'page_result')[1].data;
    assert.equal(second.http_status, retry ? 200 : 403);
    assert.equal(second.final_url, seeds[1]);
    assert.equal(summary.status, retry ? 'success' : 'partial');
    assert.deepEqual(summary.errors, retry ? {} : { POLICY_DENIED: 1 });
  });
}

// Only a standalone charset parameter describes the bytes. Other parameters
// can contain semicolons and escaped quotes inside their quoted values.
for (const [name, params, expected, encoding] of [
  ['extension', 'x-charset=latin1; charset=UTF-8', '中文', 'utf8'],
  ['quoted value', 'name="a; charset=bogus"; charset="iso-8859-1"', 'Café', 'latin1'],
  ['escaped quote', 'name="a\\"; charset=latin1"', '中文', 'utf8'],
  ['quoted pair', 'charset="utf\\-8"', '中文', 'utf8'],
  ['legacy spacing', "ChArSeT \t= 'iso-8859-1'", 'Café', 'latin1'],
  ['first label', 'charset=latin1; charset=UTF-8', 'Café', 'latin1'],
  ['default', 'x-charset=bogus', '中文', 'utf8'],
]) {
  test('RF2c response charset ' + name, async t => {
    const b = backend(t, async () => new Response(Buffer.from(expected, encoding), {
      headers: { 'content-type': 'Text/Plain; ' + params },
    }));
    const page = await b.fetch(url, t.signal);
    assert.equal(page.text, expected);
    assert.equal(page.media_type, 'text/plain');
  });
}

for (const [type, bytes] of [['bogus', 'ok'], ['utf-8', Uint8Array.of(255)]]) {
  test('RF2c response charset rejects invalid ' + type, async t => {
    const b = backend(t, async () => new Response(bytes, {
      headers: { 'content-type': 'text/plain; x-charset=latin1; charset=' + type },
    }));
    await assert.rejects(b.fetch(url, t.signal), { code: 'PARSE_ERROR', stage: 'decode' });
  });
}

for (const status of [204, 304]) {
  test('RF2c response charset no content on ' + status, async t => {
    const b = backend(t, async () => ({
      status, headers: new Headers({ 'content-type': 'text/plain; charset=unknown' }),
      body: new ReadableStream({ start(c) { c.close(); } }),
    }));
    const page = await b.fetch(url, t.signal);
    assert.equal(page.text, '');
    assert.equal(page.status, status);
    assert.equal(statusError(page)?.code, status === 304 ? 'HTTP_ERROR' : undefined);
  });
}

for (const [status, text, code] of [
  [403, 'denied', 'POLICY_DENIED'], [503, 'unavailable', 'HTTP_ERROR'],
  [503, '<title>Just a moment</title>', 'BLOCKED'],
]) {
  test('RF2c response charset preserves ' + code + ' during cleanup', async t => {
    let releases = 0;
    const b = backend(t, async () => {
      const response = releaseFault(status, text, () => { releases++; throw new Error('unlock'); });
      response.headers.set('content-type', 'text/html; title="a; charset=bad"; charset=utf-8');
      return response;
    });
    const error = statusError(await b.fetch(url, t.signal));
    assert.equal(releases, 1);
    assert.equal(error.code, code);
    assert.equal(error.retryable, code === 'HTTP_ERROR');
    assert.deepEqual(error.cause.errors.map(e => e.code), [code, 'INTERNAL_ERROR']);
  });
}

test('RF2c response charset in the run journal and extracted record', { timeout: 15000 }, async t => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (hits.length === 1) {
      res.writeHead(503, { 'content-type': 'text/plain; name="a; charset=unknown"' }).end('later');
    } else {
      res.writeHead(200, { 'content-type': 'text/html; x-charset=latin1; charset=UTF-8' }).end('<h1>中文</h1>');
    }
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const data_dir = await mkdtemp(join(tmpdir(), 'collector-charset-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const target = 'http://127.0.0.1:' + server.address().port + '/page';
  const src = source({ respect_robots_txt: false, limits: {
    min_interval_ms: 0, max_attempts_per_request: 2, retry_transient_errors: true, retry_base_ms: 1,
  } });
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [target] },
    { source: src, data_dir }));
  assert.deepEqual(hits, ['/page', '/page']);
  assert.deepEqual(events.filter(e => e.type === 'attempt_result').map(e => e.data.error?.code), ['HTTP_ERROR', undefined]);
  assert.deepEqual(events.filter(e => e.type === 'record_committed').map(e => e.data.payload.title), ['中文']);
  const summary = await readRun(events.at(-1).run_id, { data_dir });
  assert.deepEqual(summary, events.at(-1).data);
  assert.equal(summary.status, 'success');
});

// Keep both output streams open while already queued writes can still enqueue
// work on either stream. Count actual bytes as well as checking the result.
for (const [name, write] of [
  ['next tick', 'process.nextTick(() => process.stdout.write(b))'],
  ['nested microtask', 'queueMicrotask(() => queueMicrotask(() => process.stderr.write(b)))'],
  ['queued console', "process.nextTick(() => console.log('x'.repeat(b.length - 1)))"],
  ['sibling stream', "process.stdout.write('x', () => process.stderr.write(b.subarray(1)))"],
  ['same stream', "process.stderr.write('x', () => process.stderr.write(b.subarray(1)))"],
  ['bound receiver stdout', 'process.stdout.cork(); process.stderr.write.bind(process.stdout)(b)'],
  ['bound receiver stderr', 'process.stderr.cork(); process.stdout.write.bind(process.stderr)(b)'],
  ['empty receiver callback', "process.stderr.cork(); process.stdout.write.call(process.stderr, '', () => process.stdout.write(b))"],
  ['receiver across streams', `
    const { stdout, stderr } = process;
    stdout.cork(); stderr.cork();
    stdout.write('a', () => { stdout.cork.call(stderr); stderr.write(b.subarray(2)); });
    stderr.write('b')`],
  ['receiver in nested callback', `
    const { stdout, stderr } = process;
    stdout.cork();
    stdout.write('a', () => {
      stdout.cork.call(stderr);
      stdout.write.apply(stderr, [b.subarray(1)]);
    })`],
  ['corked', "process.stdout.cork(); process.stdout.cork(); process.stdout.write('x', () => process.stderr.write(b.subarray(1)))"],
  ['corked empty write', "process.stdout.cork(); process.stdout.write('', () => process.stderr.write(b))"],
  // The first callback can hold the sibling's already-queued flush write.
  ['recork sibling', `
    const { stdout, stderr } = process;
    stdout.cork(); stderr.cork();
    stdout.write('a', () => { stderr.cork(); stderr.write(b.subarray(2)); });
    stderr.write('b')`],
  ['recork nested empty write', `
    const { stdout, stderr } = process;
    const buffer = stderr.cork.bind(stderr);
    stdout.cork(); stderr.cork();
    stdout.write('a', () => {
      buffer(); buffer();
      stderr.write('', () => stdout.write(b.subarray(2)));
    });
    stderr.write('b')`],
  ['recork with active handle', `
    const { stdout, stderr } = process;
    stdout.cork(); stderr.cork();
    stdout.write('a', () => {
      const timer = setInterval(() => {}, 1000);
      stderr.cork(); stderr.write(b.subarray(2), () => clearInterval(timer));
    });
    stderr.write('b')`],
  ['recork during parse', `
    const { stdout } = process;
    let called = false;
    stdout.cork(); stdout.write(b, () => { called = true; });
    await new Promise(resolve => setImmediate(resolve));
    if (called || stdout.writableCorked !== 1) throw new Error('premature uncork');
    stdout.uncork()`],
  ['recork before finish', `
    process.stdout.write('a');
    process.stdout.end('b', () => process.stderr.write(b.subarray(2)));
    process.stdout.cork()`],
  ['recork stderr before finish', `
    process.stderr.write('a');
    process.stderr.end('b', () => process.stdout.write(b.subarray(2)));
    process.stderr.cork()`],
  ['empty callbacks', "function next(n) { if (n) process.stderr.write('', () => next(n-1)); else process.stdout.write(b); } next(16)"],
  ['chained', "process.stdout.write('x', () => process.stderr.write('y', () => process.stdout.write(b.subarray(2))))"],
  ['drain', "if (!process.stdout.write(b.subarray(0, 65536))) process.stdout.once('drain', () => process.stderr.write(b.subarray(65536))); else process.stderr.write(b.subarray(65536))"],
]) for (const size of [65536, 65537]) {
  test('RF2c queued Worker output ' + name + ' ' + size, async t => {
    const Original = threads.Worker;
    let bytes = 0, joined = 0;
    threads.Worker = class extends Original {
      constructor(...args) {
        super(...args);
        for (const output of [this.stdout, this.stderr]) output.on('data', chunk => { bytes += chunk.byteLength; });
      }
      async terminate() {
        const code = await super.terminate();
        assert.equal(this.threadId, -1);
        joined++;
        return code;
      }
    };
    syncBuiltinESMExports();
    t.after(() => { threads.Worker = Original; syncBuiltinESMExports(); });
    const initial = getEventListeners(t.signal, 'abort');
    const entry = { binding: { id: 'mixed-pages', version: '1.0.0' },
      code: moduleCode('const b = Buffer.alloc(' + size + ', 97); ' + write + '; return ' + validResult) };
    const work = parsePlugin(page, adapter, entry, t.signal);
    if (size > 65536) await assert.rejects(work, { code: 'PARSE_ERROR', retryable: false });
    else assert.equal((await work).records[0].id, 'one');
    assert.equal(bytes, size);
    assert.equal(joined, 1);
    assert.deepEqual(getEventListeners(t.signal, 'abort'), initial);
  });
}

for (const [status, payload, code] of [
  [205, '', null], [205, 'data', 'PARSE_ERROR'], [200, '', 'PARSE_ERROR'],
]) {
  test('RF2c empty response charset ' + status + ' bytes=' + payload.length, async t => {
    const b = backend(t, async () => ({
      status, headers: new Headers({ 'content-type': 'text/plain; charset=unknown' }),
      body: new ReadableStream({ start(c) { c.enqueue(Buffer.from(payload)); c.close(); } }),
    }));
    const work = b.fetch(url, t.signal);
    if (code) await assert.rejects(work, { code, stage: 'decode' });
    else {
      const page = await work;
      assert.equal(page.status, status);
      assert.equal(page.text, '');
      assert.equal(statusError(page), null);
    }
  });
}

// A destroyed stream may report writableEnded without ever reaching finish.
// Exercise both real Worker streams. The result code distinguishes an aborted
// stream from a deadline without asserting a wall-clock duration.
for (const side of ['stdout', 'stderr']) {
  for (const [name, action, valid] of [
    ['destroy without a write', 'out.destroy()', false],
    ['destroy during end', "out.end('x'); out.destroy()", false],
    ['destroy during empty end', "out.end(''); out.destroy()", false],
    ['destroy after cork', "out.cork(); out.write('x'); out.end(); out.destroy()", false],
    ['destroy sibling in callback', "out.write('x', () => other.destroy())", false],
    ['recork sibling without writing', "out.cork(); other.cork(); out.write('x', () => other.cork()); other.write('y')", true],
    ['recork then destroy', "out.cork(); other.cork(); out.write('x', () => { other.cork(); other.destroy(); }); other.write('y')", false],
    ['destroy after finish', "out.once('finish', () => out.destroy()); out.end('x')", true],
    ['explicit end at limit', "out.end('x', () => other.write(Buffer.alloc(65535)))", true],
    ['explicit end over limit', "out.end('x', () => other.write(Buffer.alloc(65536)))", false],
    ['no implicit end', "out.once('finish', () => { throw Error('unexpected finish') }); out.write('x')", true],
  ]) {
    test('RF2c Worker stream lifetime ' + side + ' ' + name, async t => {
      const other = side === 'stdout' ? 'stderr' : 'stdout';
      const code = moduleCode(`const out = process.${side}, other = process.${other}; ${action}; return ${validResult}`);
      const initial = getEventListeners(t.signal, 'abort');
      const work = parsePlugin(page, adapter, { binding: { id: 'mixed-pages', version: '1.0.0' }, code }, t.signal);
      if (valid) assert.equal((await work).records[0].id, 'one');
      else await assert.rejects(work, { code: 'PARSE_ERROR', stage: 'adapter', retryable: false });
      assert.deepEqual(getEventListeners(t.signal, 'abort'), initial);
    });
  }
}
