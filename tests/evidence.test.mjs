import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { collect, readRun, resume, validateConfig, pruneLocal } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const evidence = { raw: true, max_files: 1, max_bytes: 2000, retain_seconds: 1 };
async function setup(t) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'prune-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const run = (extra, paths = ['/ok'], opts = {}) => collect({ schema_version: '4', source_id: 'fixture',
    seed_urls: paths.map(path => site.base + path) }, { source: source(extra), data_dir, ...opts });
  return { data_dir, run };
}
test('capture default off and invalid, credentialed or session capture fails closed', async t => {
  for (const extra of [{ session_ref: 'private' }, { credential_ref: { id: 'a', version: '1' } },
    { retention: { source_max_days: 0 } }, { evidence: { raw: true } }, { evidence: { ...evidence, screenshot: true } }])
    assert.throws(() => validateConfig(source({ evidence, ...extra })), { code: 'CONFIG_INVALID' });
  const { data_dir, run } = await setup(t), events = await Array.fromAsync(run({}));
  assert.ok(!('evidence' in events.find(e => e.type === 'page_result').data));
  assert.ok(!(await readdir(join(data_dir, 'runs', events[0].run_id))).includes('artifacts'));
});
test('expired material has a separate CLI preview and apply, leaving committed state intact', async t => {
  const { data_dir, run } = await setup(t);
  const events = await Array.fromAsync(run({ evidence }, ['/ok', '/ok?id=2']));
  const target = { run_id: events[0].run_id }, before = await readRun(target.run_id, { data_dir });
  const [first, second] = events.filter(e => e.type === 'page_result').map(e => e.data.evidence);
  assert.deepEqual(second.omitted, [{ kind: 'raw', reason: 'capacity' }]);
  const file = first.files[0], path = join(data_dir, file.path), bytes = await readFile(path);
  assert.equal(file.bytes, bytes.length);
  assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'));
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o077, 0);
  await wait(1100);
  const selection = join(data_dir, 'selection.json');
  await writeFile(selection, JSON.stringify(target));
  const prune = mode => JSON.parse(execFileSync(process.execPath, ['dist/cli/index.js', 'prune', '--target', selection,
    '--data-dir', data_dir, mode], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(prune('--dry-run').expired_files, 1);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal(prune('--apply').removed, 1);
  assert.equal((await pruneLocal({ data_dir, target, apply: true })).removed, 0);
  assert.deepEqual(await readRun(target.run_id, { data_dir }), before);
});
test('run lock prevents pruning, and recovery accounts for existing material', async t => {
  const { data_dir, run } = await setup(t), pause = new AbortController();
  let run_id;
  for await (const e of run({ evidence }, ['/ok', '/ok?b'], { pause_signal: pause.signal })) {
    run_id = e.run_id;
    if (e.type === 'record_committed') {
      pause.abort();
      await assert.rejects(pruneLocal({ data_dir, target: { run_id }, apply: true }), { code: 'RESUME_INCOMPATIBLE' });
    }
  }
  const events = await Array.fromAsync(resume(run_id, { data_dir }));
  assert.equal(events.at(-1).data.status, 'success');
  assert.equal(events.filter(e => e.type === 'page_result').at(-1).data.evidence.omitted[0].reason, 'capacity');
  assert.equal((await readdir(join(data_dir, 'runs', run_id, 'artifacts'))).length, 1);
});
test('byte cap does not truncate, and an unsafe evidence directory cannot commit success', async t => {
  const { data_dir, run } = await setup(t);
  const out = await Array.fromAsync(run({ evidence: { ...evidence, max_bytes: 1 } }));
  assert.equal(out.find(e => e.type === 'page_result').data.evidence.files.length, 0);
  const outside = join(data_dir, 'outside'); await mkdir(outside);
  let failure;
  try {
    for await (const e of run({ evidence })) if (e.type === 'run_started')
      await symlink(outside, join(data_dir, 'runs', e.run_id, 'artifacts'), 'junction');
  } catch (e) { failure = e; }
  assert.equal(failure?.code, 'STORAGE_ERROR');
  assert.deepEqual(await readdir(outside), []);
  await assert.rejects(pruneLocal({ data_dir, target: { run_id: '..' }, apply: true }), { code: 'CONFIG_INVALID' });
});
test('idle sessions expire on reuse or explicit prune, isolated by ref and protected while open', async t => {
  const { data_dir, run } = await setup(t);
  const target = { source_id: 'fixture', backend: 'impit', session_ref: 'one' };
  const config = { session_ref: 'one', session_idle_seconds: 1 };
  const expiry = {};
  for (const session_ref of ['one','two']) {
    const before = Date.now();
    await Array.fromAsync(run({ ...config, session_ref }, ['/set-session']));
    const path = join(data_dir, 'sessions', target.source_id, target.backend, session_ref, 'state.json');
    expiry[session_ref] = JSON.parse(await readFile(path, 'utf8')).expires_at;
    assert.ok(expiry[session_ref] >= before + 1000 && expiry[session_ref] <= Date.now() + 1000);
  }
  // The second crawl may itself take longer than the first session's lifetime.
  // Check both sides of the persisted boundary independently of machine load.
  const clock = t.mock.method(Date, 'now', () => expiry.one - 1);
  assert.equal((await pruneLocal({ data_dir, target })).expired_files, 0);
  clock.mock.mockImplementation(() => expiry.one);
  assert.equal((await pruneLocal({ data_dir, target })).expired_files, 1);
  assert.equal((await pruneLocal({ data_dir, target, apply: true })).removed, 1);
  assert.equal((await pruneLocal({ data_dir, target, apply: true })).removed, 0);
  clock.mock.restore();
  await wait(Math.max(0, expiry.two - Date.now() + 1));
  assert.equal((await pruneLocal({ data_dir, target: { ...target, session_ref: 'two' } })).expired_files, 1);
  const events = await Array.fromAsync(run({ ...config, session_ref: 'two' }, ['/read-http-session']));
  assert.equal(events.find(e => e.type === 'record_committed').data.payload.title, 'cookie:no');
  for await (const e of run(config)) if (e.type === 'attempt_started')
    await assert.rejects(pruneLocal({ data_dir, target, apply: true }), { code: 'RESUME_INCOMPATIBLE' });
});
