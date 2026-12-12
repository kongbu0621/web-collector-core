import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../../dist/index.js';
import { fixture, source } from '../fixture.mjs';

const browser_manifest = process.env.COLLECTOR_TEST_BROWSER_MANIFEST;
assert.ok(browser_manifest);
for (const mode of ['browser', 'stealth']) test(mode + ' captures validated DOM and actual viewport before page release', async t => {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'local-capture-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ mode, browser: { wait_selector: 'h1' }, limits: { min_interval_ms: 0, run_timeout_ms: 60000 },
    evidence: { raw: true, screenshot: true, max_files: 2, max_bytes: 8000000, retain_seconds: 3600 } });
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/dynamic'] },
    { data_dir, source: config, browser_manifest }));
  assert.equal(events.at(-1).data.status, 'success');
  const { files, omitted } = events.find(e => e.type === 'page_result').data.evidence;
  assert.equal(files.length, 2);
  assert.deepEqual(omitted, []);
  for (const file of files) {
    const bytes = await readFile(join(data_dir, file.path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    if (file.kind === 'png') assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    else assert.match(bytes.toString(), /<div id="app"><h1>Rendered by JavaScript<\/h1>/);
  }
});

for (const mode of ['browser', 'stealth']) test(mode + ' login invalidation clears cookies and domain storage before same-run reuse', async t => {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'expire-login-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ mode, session_ref: 'local', session_clear_on_auth_failure: true,
    browser: { auth_selector: '#login' }, limits: { min_interval_ms: 0, run_timeout_ms: 90000 } });
  const events = await Array.fromAsync(collect({ schema_version: '4', source_id: 'fixture',
    seed_urls: ['/set-session', '/login', '/read-session'].map(p => site.base + p) }, { data_dir, source: config, browser_manifest }));
  assert.deepEqual(events.filter(e => e.type === 'record_committed').map(e => e.data.payload.title), ['Saved', 'cookie:no/storage:none']);
  assert.equal(events.at(-1).data.errors.AUTH_REQUIRED, 1);
});
