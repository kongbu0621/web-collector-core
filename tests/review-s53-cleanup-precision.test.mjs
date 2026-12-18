import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, executeCleanup, exportRun, planCleanup, readRun } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const day = 86400000;

async function setup(t, area, retention) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 's53-deadline-'));
  t.after(() => site.close());
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'] };
  const evidence = area === 'raw' ? { raw: true, max_files: 2, max_bytes: 8192, retain_seconds: 1200 } : undefined;
  const rows = await Array.fromAsync(collect(request, { data_dir,
    source: source({ respect_robots_txt: false, retention, evidence }) }));
  const id = rows[0].run_id, summary = rows.at(-1).data;
  assert.equal(summary.status, 'success');
  const file = area === 'raw' ? join(data_dir, rows.find(e => e.type === 'page_result').data.evidence.files[0].path)
    : area === 'export' ? join(data_dir, (await exportRun(id, { data_dir, format: 'json' })).path)
    : join(data_dir, 'runs', id, area);
  const options = { data_dir, run_ids: [id] };
  const preview = async (extra = {}) => (await planCleanup({ ...options, ...extra })).entries.find(e => e.run_id === id);
  return { file, id, summary, started: Date.parse(rows[0].timestamp), options, preview };
}

// Simulate a nanosecond clock independently of filesystem precision. Change
// only the observed mtime of an ordinary file in cleanup's inventory.
for (const area of ['records.jsonl', 'export', 'raw']) {
  test('S5.3 local cleanup reports the first eligible millisecond / ' + area, async t => {
    const { file, preview } = await setup(t, area, { retain_days: 1 });
    const base = Date.now() + 60000;
    let ns = 0n;
    const original = fs.promises.lstat;
    const hook = t.mock.method(fs.promises, 'lstat', async (path, ...args) => {
      const item = await original(path, ...args);
      if (path === file && typeof item.mtimeNs === 'bigint') item.mtimeNs = BigInt(base) * 1000000n + ns;
      return item;
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
    t.mock.method(Date, 'now', () => base + day);
    for (const [offset, ms] of [[-1000001, -1], [-1, 0], [0, 0], [1, 1], [999999, 1], [1000000, 1], [1000001, 2]]) {
      ns = BigInt(offset);
      const entry = await preview();
      assert.equal(Date.parse(entry.eligible_after), base + day + ms, 'offset ' + offset);
      assert.equal(entry.decision, offset <= 0 ? 'candidate' : 'protected');
      assert.equal(entry.reason, offset <= 0 ? 'expired' : 'not_expired');
    }
  });

  test('S5.3 local cleanup keeps bytes until the complete retention interval / ' + area, async t => {
    const { file, preview, summary, id, options } = await setup(t, area, { retain_days: 3 });
    const before = await readFile(file), seconds = Math.ceil(Date.now() / 1000) + 60.0005;
    await utimes(file, seconds, seconds);
    const { mtimeNs } = await stat(file, { bigint: true });
    const deadline = Number((mtimeNs + 999999n) / 1000000n) + day;
    let now = deadline - 1;
    t.mock.method(Date, 'now', () => now);
    const selection = { ...options, retain_days: 1 };
    const early = await preview(selection);
    assert.equal(early.decision, 'protected');
    assert.equal(Date.parse(early.eligible_after), deadline);
    if (process.platform === 'linux') assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(await readRun(id, { data_dir: options.data_dir }), summary);
    now++;
    assert.equal((await preview()).decision, 'protected');
    assert.equal((await preview(selection)).decision, 'candidate');
    if (process.platform === 'linux') {
      assert.equal((await executeCleanup(selection)).totals.deleted_runs, 1);
      await assert.rejects(readFile(file), { code: 'ENOENT' });
      assert.equal((await executeCleanup(selection)).totals.deleted_runs, 0);
    }
  });
}

test('S5.3 rounded export time cannot extend the source maximum', async t => {
  const { file, started, preview } = await setup(t, 'export', { retain_days: 3, source_max_days: 1 });
  const seconds = Math.ceil(Date.now() / 1000) + 60.0005;
  await utimes(file, seconds, seconds);
  let now = started + day - 1;
  t.mock.method(Date, 'now', () => now);
  const prior = await preview();
  assert.equal(prior.decision, 'protected');
  assert.equal(Date.parse(prior.eligible_after), started + day);
  now++;
  assert.equal((await preview()).decision, 'candidate');
});
