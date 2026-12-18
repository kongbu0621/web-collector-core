import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, resume, readRun, exportRun, planCleanup, executeCleanup } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function snapshot(dir) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const entries = await Promise.all(files.map(async f => {
    const path = join(f.parentPath, f.name);
    return [path, f.isDirectory() ? null : await readFile(path)];
  }));
  return Object.fromEntries(entries);
}

for (const state of ['paused', 'completed']) {
  for (const operation of ['read', 'resume', 'export', 'CLI resume', 'CLI export']) {
    test('RF4 G10 missing writer preserves ' + state + ' run during ' + operation, async t => {
      const data_dir = await mkdtemp(join(tmpdir(), 'rf4-writer-'));
      t.after(() => rm(data_dir, { recursive: true, force: true }));
      const site = await fixture();
      t.after(() => site.close());
      const pause = new AbortController();
      const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok', site.base + '/query?id=second'] };
      const config = source({ respect_robots_txt: false });
      const events = [];
      for await (const event of collect(request, { data_dir, source: config, pause_signal: pause.signal })) {
        events.push(event);
        if (state === 'paused' && event.type === 'record_committed') pause.abort();
      }
      const { run_id: id, data: summary } = events.at(-1);
      assert.equal(summary.lifecycle_state, state);
      const options = { data_dir, run_ids: [id], retain_days: 0 };
      const entry = report => report.entries.find(item => item.run_id === id);
      const writer = join(data_dir, 'runs', id, 'writer.sqlite');
      const saved = join(data_dir, 'saved.sqlite');
      await rename(writer, saved);
      const hits = site.hits.length, before = await snapshot(data_dir);
      assert.equal(entry(await planCleanup(options)).reason, 'invalid_journal');

      if (operation === 'read') {
        assert.deepEqual(await readRun(id, { data_dir }), summary);
      } else if (operation === 'resume') {
        await assert.rejects(Array.fromAsync(resume(id, { data_dir })), { code: 'STORAGE_ERROR' });
      } else if (operation === 'export') {
        await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
      } else {
        const command = operation.split(' ')[1];
        const args = [cli, command, '--data-dir', data_dir, '--run-id', id];
        if (command === 'export') args.push('--format', 'json');
        const result = await promisify(execFile)(process.execPath, args, { timeout: 15000 }).catch(error => error);
        assert.equal(result.code, 4);
        assert.equal(JSON.parse(result.stdout).error.code, 'STORAGE_ERROR');
      }
      assert.equal(site.hits.length, hits);
      assert.deepEqual(await snapshot(data_dir), before);
      assert.equal(entry(await planCleanup(options)).reason, 'invalid_journal');
      const applied = await executeCleanup(options);
      assert.equal(applied.totals.deleted_runs, 0);
      assert.equal(entry(applied).outcome, 'protected');

      // Reuse the original lock to check that failed admission left no owner.
      await rename(saved, writer);
      if (state === 'paused') {
        const rest = await Array.fromAsync(resume(id, { data_dir }));
        assert.equal(rest.at(-1).data.status, 'success');
        assert.equal(site.hits.length, hits + 1);
      }
      const report = await exportRun(id, { data_dir, format: 'json' });
      const records = JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
      assert.deepEqual(records.map(record => record.payload.title), ['测试项目 Café', 'second']);
    });
  }
}
