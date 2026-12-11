import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import https from 'node:https';
import { collect, resume, capabilities, eventSchema, validateConfig } from '../../dist/index.js';
import { SessionStore } from '../../dist/storage/session-store.js';
import { fixture, source } from '../fixture.mjs';

const manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(manifest, 'Set COLLECTOR_TEST_BROWSER_MANIFEST to an explicitly installed manifest; this suite never silently skips real browsers.');
let site, root;
before(async () => { site = await fixture(); root = await mkdtemp(join(tmpdir(), 'collector-real-browser-')); });
after(async () => { await site?.close(); await rm(root, { recursive: true, force: true }); });
const limits = { min_interval_ms: 0, http_timeout_ms: 3000, browser_timeout_ms: 15000, run_timeout_ms: 90000, challenge_wait_ms: 150 };
const recs = events => events.filter(e => e.type === 'record_committed').map(e => e.data);
const attempts = events => events.filter(e => e.type === 'attempt_result').map(e => e.data);
const pages = events => events.filter(e => e.type === 'page_result').map(e => e.data);
async function run(paths, extra = {}, options = {}) {
  const config = source({ mode: 'browser', limits, ...extra });
  const events = [];
  for await (const event of collect({ schema_version: '2', source_id: config.source_id, seed_urls: paths.map(p => site.base + p) },
    { source: config, data_dir: root, browser_manifest: manifest, ...options })) { eventSchema.parse(event); events.push(event); }
  assert.ok(['run_finished', 'run_paused'].includes(events.at(-1)?.type)); return events;
}
test('doctor actually launches both pinned engines; no browser substitution', async () => {
  const report = await capabilities({ browser_manifest: manifest, data_dir: root });
  for (const name of ['chromium', 'camoufox']) { assert.equal(report.backends[name].available, true, JSON.stringify(report)); assert.equal(report.backends[name].launch_verified, true); assert.equal(report.backends[name].request_guard_verified,true); }
  assert.equal(report.features.https_redirect_policy_before_send,true);
  assert.equal(report.backends.camoufox.version, '152.0.4-beta.30');
});
for (const mode of ['browser', 'stealth']) {
  test(`${mode}: real JavaScript rendering and genuine engine features`, async () => {
    const result = await run(['/dynamic', '/fingerprint'], { mode, browser: { wait_selector: 'h1' } });
    assert.equal(result.at(-1).data.status, 'success', JSON.stringify(pages(result)));
    assert.equal(recs(result)[0].payload.title, 'Rendered by JavaScript');
    const fingerprint = JSON.parse(recs(result)[1].payload.title);
    assert.equal(fingerprint.webdriver, mode === 'browser');
    assert.match(fingerprint.ua, mode === 'browser' ? /Chrome\/151/ : /Firefox\/152/);
    assert.equal(attempts(result)[0].browser_version, mode === 'browser' ? '151.0.7922.34' : '152.0.4-beta.30');
  });
  test(`${mode}: private cookie/localStorage reuse, backend and source isolation`, async () => {
    const ref = `reuse-${mode}`;
    await run(['/set-session'], { mode, session_ref: ref });
    const reused = await run(['/read-session'], { mode, session_ref: ref });
    assert.equal(recs(reused)[0]?.payload.title, 'cookie:yes/storage:saved', JSON.stringify(pages(reused)));
    const isolated = await run(['/read-session'], { mode, session_ref: ref, source_id: 'another-source' });
    assert.equal(recs(isolated)[0].payload.title, 'cookie:no/storage:none');
    const backend = mode === 'browser' ? 'chromium' : 'camoufox';
    const statePath = join(root, 'sessions', 'fixture', backend, ref, 'state.json');
    const saved = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(reused).includes('private-fixture'));
    if (mode === 'stealth') {
      const originalConfig = saved.state.config;
      await run(['/read-session'], { mode, session_ref: ref });
      assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).state.config, originalConfig, 'Camoufox fingerprint must remain stable across launches');
    }
    const opposite = await run(['/read-session'], { mode: mode === 'browser' ? 'stealth' : 'browser', session_ref: ref });
    assert.equal(recs(opposite)[0].payload.title, 'cookie:no/storage:none');
  });
  test(`${mode}: bounded challenge handling, auth marker and status classification`, async () => {
    const result = await run(['/challenge', '/login', '/status/403', '/status/401'], { mode, browser: { auth_selector: '#login' } });
    assert.deepEqual(pages(result).map(p => p.error?.code), [mode === 'stealth' ? 'HUMAN_REQUIRED' : 'BLOCKED', 'AUTH_REQUIRED', 'POLICY_DENIED', 'AUTH_REQUIRED']);
    assert.equal(recs(result).length, 0);
    assert.equal(pages(result)[2].http_status, 403);
    const start = site.hits.length;
    const rate = await run(['/status/429', '/ok'], { mode });
    assert.equal(attempts(rate)[0].error.code, 'RATE_LIMITED'); assert.equal(attempts(rate)[0].error.retry_after_ms, 60000);
    assert.ok(!site.hits.slice(start).some(h => h.url === '/ok'));
  });
}
test('auto performs HTTP -> Chromium -> real Camoufox with one shared attempt budget', async () => {
  const result = await run(['/bot-check'], { mode: 'auto' });
  assert.deepEqual(attempts(result).map(a => [a.backend, a.error?.code ?? null]), [['impit', 'CONTENT_INVALID'], ['chromium', 'BLOCKED'], ['camoufox', null]]);
  assert.equal(recs(result)[0].payload.title, 'Local engine check passed');
  assert.equal(result.at(-1).data.counts.attempts, 3);
  const capped = await run(['/bot-check'], { mode: 'auto', limits: { ...limits, max_attempts_per_request: 2 } });
  assert.equal(capped.at(-1).data.coverage, 'capped'); assert.equal(pages(capped)[0].error.code, 'BUDGET_EXCEEDED'); assert.equal(attempts(capped).length, 2);
});
test('auto does not escalate 429, 401, permission denial or robots denial', async () => {
  for (const path of ['/status/429', '/status/401', '/status/403', '/denied']) {
    const result = await run([path], { mode: 'auto' }); assert.equal(attempts(result).length, 1); assert.equal(attempts(result)[0].backend, 'impit');
  }
});
test('total run attempt budget stops pending work', async () => {
  const result = await run(['/ok', '/dynamic', '/ok?next=1'], { mode: 'auto', limits: { ...limits, max_total_attempts: 1 } });
  assert.equal(result.at(-1).data.counts.attempts, 1); assert.equal(result.at(-1).data.coverage, 'capped'); assert.ok(result.at(-1).data.counts.pending_pages > 0);
});
test('read-only click and selector wait complete before extraction', async () => {
  const result = await run(['/click'], { browser: { actions: [{ type: 'click', selector: '#more' }], wait_selector: 'h1' } });
  assert.equal(recs(result)[0]?.payload.title, 'After click', JSON.stringify(pages(result)));
});
test('POST is blocked and cannot cause a server mutation', async () => {
  const start = site.hits.length;
  const result = await run(['/post-request'], { browser: { wait_selector: '#ready' } });
  assert.equal(pages(result)[0].error.code, 'POLICY_DENIED'); assert.ok(!site.hits.slice(start).some(h => h.url === '/write'));
});
test('browser robots, redirect and credential URL policies hold before outgoing requests', async () => {
  const start = site.hits.length;
  const result = await run(['/denied', '/offsite', '/secret-redirect']);
  assert.deepEqual(pages(result).map(p => p.error?.code), ['POLICY_DENIED', 'POLICY_DENIED', 'POLICY_DENIED']);
  assert.ok(!site.hits.slice(start).some(h => h.url.includes('api_key') || h.url === '/denied'));
  assert.ok(!JSON.stringify(result).includes('fixture-secret'));
});
test('browser transfer and subrequest budgets are enforced', async () => {
  const large = await run(['/large'], { respect_robots_txt: false, limits: { ...limits, max_response_bytes: 256 } });
  assert.equal(pages(large)[0].error.code, 'CONTENT_TOO_LARGE');
  const redirects = await run(['/redirect'], { limits: { ...limits, max_browser_requests: 1 } });
  assert.equal(pages(redirects)[0].error.code, 'BUDGET_EXCEEDED');
});
test('browser cancellation closes the run and reports no successful record', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 700);
  try { const result = await run(['/slow'], {}, { signal: controller.signal }); assert.equal(result.at(-1).data.status, 'cancelled'); assert.equal(recs(result).length, 0); }
  finally { clearTimeout(timer); }
});
test('HTTP session reuse stays separate from browser contexts', async () => {
  await run(['/set-session'], { mode: 'http', session_ref: 'http-private' });
  const reused = await run(['/read-http-session'], { mode: 'http', session_ref: 'http-private' });
  assert.equal(recs(reused)[0]?.payload.title, 'cookie:yes');
  const isolated = await run(['/read-session'], { mode: 'browser', session_ref: 'http-private' });
  assert.equal(recs(isolated)[0]?.payload.title, 'cookie:no/storage:none');
});
test('incompatible session bindings and concurrent writers are refused', async () => {
  const config = validateConfig(source({ session_ref: 'exclusive' }));
  const one = new SessionStore(), two = new SessionStore();
  await one.open(root, config, 'impit', 'test-version');
  await assert.rejects(() => two.open(root, config, 'impit', 'test-version'), { code: 'RESUME_INCOMPATIBLE' });
  one.state = { value: 'private' }; await one.save(); await one.close();
  await assert.rejects(() => two.open(root, config, 'impit', 'different-version'), { code: 'RESUME_INCOMPATIBLE' });
});
test('wrong or missing pinned browser files fail without silently switching engines', async () => {
  const wrong = join(root, 'wrong-manifest.json');
  await writeFile(wrong, JSON.stringify({ schema_version: '1', camoufox: { build: 'chromium-headless', directory: root } }));
  await assert.rejects(() => run(['/ok'], { mode: 'stealth' }, { browser_manifest: wrong }), { code: 'CAPABILITY_UNAVAILABLE' });
});
test('resource hosts need explicit scope and exact private-address exceptions', async () => {
  let resourceHits = 0;
  const resource = http.createServer((_req, res) => { resourceHits++; res.setHeader('content-type', 'application/javascript'); res.end('document.querySelector("h1").textContent="CDN ready";document.querySelector("h1").id="ready"'); });
  await new Promise(resolve => resource.listen(0, '127.0.0.2', resolve));
  const page = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.setHeader('content-type', 'text/plain'); res.end('User-agent: *\nAllow: /\n'); return; }
    res.setHeader('content-type', 'text/html'); res.end(`<h1>Loading</h1><script src="http://127.0.0.2:${resource.address().port}/resource.js"></script>`);
  });
  await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
  async function sample(extra) {
    const config = source({ mode: 'browser', respect_robots_txt: false, limits, browser: { wait_selector: '#ready' }, ...extra });
    const events = []; for await (const event of collect({ schema_version: '2', source_id: 'fixture', seed_urls: [`http://127.0.0.1:${page.address().port}/`] }, { source: config, data_dir: root, browser_manifest: manifest })) events.push(event); return events;
  }
  try {
    assert.equal(pages(await sample({}))[0].error.code, 'POLICY_DENIED'); assert.equal(resourceHits, 0);
    assert.equal(pages(await sample({ resource_hosts: ['127.0.0.2'] }))[0].error.code, 'POLICY_DENIED'); assert.equal(resourceHits, 0);
    const valid = await sample({ resource_hosts: ['127.0.0.2'], allowed_private_addresses: ['127.0.0.1', '127.0.0.2'] });
    assert.equal(recs(valid)[0]?.payload.title, 'CDN ready', JSON.stringify(pages(valid))); assert.ok(resourceHits > 0);
  } finally { resource.closeAllConnections(); page.closeAllConnections(); await Promise.all([new Promise(r => resource.close(r)), new Promise(r => page.close(r))]); }
});
test('both browsers keep TLS validation enabled', async () => {
  const server = https.createServer({ key: await readFile(new URL('../tls/fixture-key.pem', import.meta.url)), cert: await readFile(new URL('../tls/fixture-cert.pem', import.meta.url)) }, (_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<h1>Untrusted certificate</h1>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const mode of ['browser', 'stealth']) {
      const events = [], config = source({ mode, limits, respect_robots_txt: false });
      for await (const event of collect({ schema_version: '2', source_id: 'fixture', seed_urls: [`https://127.0.0.1:${server.address().port}/`] }, { source: config, data_dir: root, browser_manifest: manifest })) events.push(event);
      assert.equal(pages(events)[0].error.code, 'TLS_ERROR', JSON.stringify(pages(events))); assert.equal(recs(events).length, 0);
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
test('a page timeout permits later pages to use a fresh browser', async () => {
  const result = await run(['/slow', '/ok'], { limits: { ...limits, browser_timeout_ms: 1800 } });
  assert.equal(pages(result)[0].error.code, 'TIMEOUT'); assert.equal(pages(result)[1].page_status, 'success'); assert.equal(result.at(-1).data.status, 'partial');
});

test('explicit read-only POST endpoints work in both real engines', async () => {
  for (const mode of ['browser', 'stealth']) {
    const result = await run(['/post-readonly'], { mode, read_only_post_endpoints: [{host:'127.0.0.1',path_prefix:'/readonly-query'}], browser: {wait_selector:'#ready'} });
    assert.equal(recs(result)[0]?.payload.title, 'Read-only result', JSON.stringify(pages(result)));
  }
});

for (const mode of ['browser', 'stealth']) {
  test(`${mode}: HTTP redirect robots denial prevents the redirected request`, async () => {
    const start = site.hits.length; const result = await run(['/redirect-denied'], { mode });
    assert.equal(pages(result)[0].error.code, 'POLICY_DENIED');
    assert.ok(!site.hits.slice(start).some(h => h.url === '/denied'));
  });
  test(`${mode}: persisted browser session and queue resume after SIGKILL`, async () => {
    const configPath = join(root, mode+'-crash-source.json'), requestPath = join(root, mode+'-crash-request.json');
    const config = source({ mode, limits, session_ref: mode+'-crash-resume' });
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(requestPath, JSON.stringify({schema_version:'3',source_id:'fixture',seed_urls:[site.base+'/set-session',site.base+'/read-session']}));
    let id;
    await new Promise((resolve,reject) => {
      const child = spawn(process.execPath, ['dist/cli/index.js','collect','--source',configPath,'--request',requestPath,'--data-dir',root,'--browser-manifest',manifest]);
      let pending='',stderr='';
      const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('Browser child timed out: '+stderr));},30000);
      child.stderr.on('data',chunk=>stderr+=chunk);
      child.stdout.on('data',chunk=>{pending+=chunk;while(pending.includes('\n')){const n=pending.indexOf('\n'),line=pending.slice(0,n);pending=pending.slice(n+1);if(line){const e=JSON.parse(line);id??=e.run_id;if(e.type==='record_committed')child.kill('SIGKILL');}}});
      child.on('error',reject);child.on('close',(_code,signal)=>{clearTimeout(timer);signal==='SIGKILL'&&id?resolve():reject(new Error(stderr));});
    });
    const start=site.hits.length,events=[];
    for await(const event of resume(id,{data_dir:root,browser_manifest:manifest}))events.push(event);
    assert.equal(events.at(-1).data.status,'success',JSON.stringify(events));
    assert.equal(recs(events).at(-1).payload.title,'cookie:yes/storage:saved');
    assert.equal(events.at(-1).data.counts.attempts,2);
    assert.ok(!site.hits.slice(start).some(h=>h.url==='/set-session'));
  });
}
test('HTTP document redirect cannot borrow the wider resource host scope', async () => {
  let hits=0;
  const target=http.createServer((_req,res)=>{hits++;res.end('<h1>Should not be requested</h1>');});
  await new Promise(r=>target.listen(0,'127.0.0.2',r));
  const origin=http.createServer((_req,res)=>{res.writeHead(302,{location:`http://127.0.0.2:${target.address().port}/`});res.end();});
  await new Promise(r=>origin.listen(0,'127.0.0.1',r));
  try {
    for(const mode of ['browser','stealth']) {
      const config=source({mode,limits,respect_robots_txt:false,resource_hosts:['127.0.0.2'],allowed_private_addresses:['127.0.0.1','127.0.0.2']});
      const events=[];for await(const event of collect({schema_version:'3',source_id:'fixture',seed_urls:[`http://127.0.0.1:${origin.address().port}/`]},{source:config,data_dir:root,browser_manifest:manifest}))events.push(event);
      assert.equal(pages(events)[0].error.code,'POLICY_DENIED'); assert.equal(hits,0);
    }
  } finally {origin.closeAllConnections();target.closeAllConnections();await Promise.all([new Promise(r=>origin.close(r)),new Promise(r=>target.close(r))]);}
});
