import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { CollectorError, validateConfig } from '../dist/index.js';
import { BrowserBackend } from '../dist/backends/browser.js';
import { ImpitBackend } from '../dist/backends/impit.js';
import { source } from './fixture.mjs';

const url = 'http://127.0.0.1/page';
const rate = stage => new CollectorError('RATE_LIMITED', stage, 'Cooling down.', true, 120000);
const storage = stage => new CollectorError('STORAGE_ERROR', stage, 'Write failed.');
const network = new CollectorError('NETWORK_ERROR', 'transport', 'Transport closed.');

function fixturePage(t, policy, config = validateConfig(source({ mode: 'browser' }))) {
  const writes = [], trace = [], control = new AbortController();
  const backend = new BrowserBackend(config, { backend: 'chromium', version: 'fixture' }, policy, '.',
    () => trace.push('dispatch'), delay => writes.push(delay));
  t.after(() => backend.close());
  const generation = backend.generation;
  const page = Object.assign(new EventEmitter(), {
    url: () => url, content: async () => '<h1>Fixture</h1>', frames: () => [],
    goto: async () => { trace.push('goto'); },
    close: async () => { trace.push('close'); },
  });
  Object.assign(generation, { start: async () => {}, context: {
    newPage: async () => page, cookies: async () => [], unrouteAll: async () => { trace.push('routes'); },
  } });
  Object.assign(generation.gate, { bind: async () => {}, unbind: async () => {}, idle: async () => {} });
  generation.session.save = async () => {};
  const fetch = () => backend.fetch(url, control.signal);
  const cleaned = () => {
    assert.deepEqual(trace, ['goto', 'close', 'routes']);
    assert.deepEqual(page.eventNames(), []);
    assert.equal(backend.guardFailure, undefined);
    assert.equal(backend.authorizeRequest, undefined);
    assert.equal(backend.requestSignal, undefined);
  };
  return { backend, generation, page, control, fetch, cleaned, writes };
}

// Start an asset check after the page's last idle wait. The page can unbind
// before the policy settles, so the transport need not notify the page again.
async function dispatchCase(t, path, stage, options = {}) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const error = options.error ?? rate(stage);
  const check = async () => { entered.resolve(); await release.promise; throw error; };
  const f = fixturePage(t, {
    ensureRobots: async target => { if (target.href !== url && stage === 'http') await check(); },
    pace: check,
  });
  let reported;
  const { page, backend, generation } = f;
  generation.session.save = async () => {
    const dispatch = path === 'gate'
      ? backend.authorizeRequest({ url: 'https://127.0.0.1/image', method: 'GET', type: 'Image', body_bytes: 0, redirect_count: 0 })
      : generation.proxy.authorize(new URL('http://127.0.0.1/image'), {});
    const done = dispatch.catch(cause => {
      reported = cause;
      if (options.relay) backend.guardFailure?.(cause);
    });
    await entered.promise;
    if (options.active) { release.resolve(); await done; }
    if (options.stop) f.control.abort(new CollectorError(options.stop, 'runtime', 'Stopped.'));
    if (options.crash) page.emit('crash');
  };
  const close = page.close;
  page.close = async () => {
    await close();
    release.resolve();
    if (options.cleanup) throw storage('cleanup');
  };
  const work = f.fetch();
  if (error === network) assert.equal((await work).status, 200);
  else if (options.cleanup) await assert.rejects(work, { code: 'STORAGE_ERROR', stage: 'cleanup' });
  else if (options.stop && error.code !== 'STORAGE_ERROR') await assert.rejects(work, { code: options.stop });
  else await assert.rejects(work, { code: error.code, stage: error.stage, retry_after_ms: error.retry_after_ms });
  assert.equal(reported, error);
  assert.deepEqual(f.writes, []);
  f.cleaned();
}

for (const path of ['gate', 'proxy']) {
  for (const stage of ['http', 'batch']) {
    for (const [name, options] of [
      ['unbound', {}], ['crash', { crash: true }], ['active', { active: true }],
      ['relayed', { active: true, relay: true }], ['cleanup', { cleanup: true }],
      ['pause', { stop: 'PAUSED' }], ['cancel', { stop: 'CANCELLED' }],
      ['write', { stop: 'CANCELLED', error: storage('journal') }], ['network', { error: network }],
    ]) test('RF2a dispatch ' + path + ' ' + stage + ' ' + name, { timeout: 5000 },
      t => dispatchCase(t, path, stage, options));
  }
}

for (const stage of ['unbind', 'drain', 'proxy']) {
  test('RF2a closing limit via ' + stage, async t => {
    const f = fixturePage(t, { ensureRobots: async () => {} });
    const error = rate('batch');
    let closing = false;
    f.generation.gate.unbind = async () => {
      closing = true;
      if (stage === 'unbind') f.backend.guardFailure?.(error);
    };
    f.generation.gate.idle = async () => {
      if (!closing) return;
      if (stage === 'drain') f.backend.guardFailure?.(error);
      if (stage === 'proxy') f.generation.proxy.last_error = error;
    };
    await assert.rejects(f.fetch(), { code: 'RATE_LIMITED', stage: 'batch' });
    assert.deepEqual(f.writes, []);
    f.cleaned();
  });
}

test('RF2a closing robots response records a single cooldown', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers(), requests = [], deadlines = [];
  const server = createServer((req, res) => { requests.push(req.url); entered.resolve(res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const config = validateConfig(source({ mode: 'browser', respect_robots_txt: true,
    limits: { min_interval_ms: 0, http_timeout_ms: 8000 } }));
  const policy = new ImpitBackend(config, undefined, undefined, {
    get: () => 0, set: () => {}, limited: delay => deadlines.push(delay),
  });
  t.after(() => policy.close());
  await policy.start();
  const f = fixturePage(t, {
    ensureRobots: async (target, signal) => { if (target.href !== url) await policy.ensureRobots(target, signal); },
  }, config);
  let response, rejected;
  f.generation.session.save = async () => {
    const asset = new URL('http://127.0.0.1:' + server.address().port + '/image');
    const pending = f.generation.proxy.authorize(asset, {}).catch(error => { rejected = error; });
    response = await Promise.race([entered.promise, pending.then(() => { throw rejected; })]);
  };
  const close = f.page.close;
  f.page.close = async () => {
    await close();
    response.writeHead(429, { 'retry-after': '120' }).end();
  };
  await assert.rejects(f.fetch(), { code: 'RATE_LIMITED', stage: 'http', retry_after_ms: 120000 });
  assert.equal(rejected.code, 'RATE_LIMITED');
  assert.deepEqual(requests, ['/robots.txt']);
  assert.deepEqual(deadlines, [120000]);
  assert.deepEqual(f.writes, []);
  f.cleaned();
});
