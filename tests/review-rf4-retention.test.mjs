import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect, planCleanup, executeCleanup, readRun } from '../dist/index.js';
import { fixture, source } from './fixture.mjs';

const linux = { skip: process.platform !== 'linux' };
async function setup(t) {
  const data_dir = await mkdtemp(join(tmpdir(), 'rf4-retention-'));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  const site = await fixture();
  t.after(() => site.close());
  const create = async () => {
    const events = await Array.fromAsync(collect({
      schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok'],
    }, { data_dir, source: source({ respect_robots_txt: false }) }));
    assert.equal(events.at(-1).data.status, 'success');
    return events[0].run_id;
  };
  const id = await create();
  return { id, create, dir: join(data_dir, 'runs', id), options: { data_dir, retain_days: 0 } };
}

// Fail after the real close so the test can verify every lock was released.
// A successful scan reads each database on both sides of the inventory.
// The per-run recheck already holds the writer, so it only reads the journal.
async function duringClose(target, at, fault, task) {
  const { close, prepare } = DatabaseSync.prototype;
  const controller = new AbortController();
  let closes = 0, readsFailed = 0;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    if (fault === 'read and close' && closes + 1 === at && this.location() === target &&
        /PRAGMA schema_version|SELECT value FROM meta/.test(sql)) {
      readsFailed++;
      throw new Error('private read detail');
    }
    return prepare.call(this, sql, ...args);
  };
  DatabaseSync.prototype.close = function () {
    const path = this.location();
    close.call(this);
    if (path !== target || ++closes !== at) return;
    if (fault === 'cancel and close') controller.abort();
    throw new Error('private close detail');
  };
  try { return await task(controller.signal); }
  finally {
    Object.assign(DatabaseSync.prototype, { close, prepare });
    assert.equal(closes, at);
    assert.equal(readsFailed, Number(fault === 'read and close'));
  }
}

for (const step of ['preview', 'apply scan', 'recheck']) {
  for (const name of step === 'recheck' ? ['run.sqlite'] : ['writer.sqlite', 'run.sqlite']) {
    for (const pass of [1, 2]) for (const fault of ['close', 'read and close', 'cancel and close']) {
      test(`RF4 G01/G06 cleanup ${step} ${name} pass ${pass} / ${fault}`, linux, async t => {
        const { id, dir, options, create } = await setup(t);
        const recheck = step === 'recheck';
        const peer = step === 'apply scan' ? await create() : undefined;
        const snapshot = () => readFile(join(dir, 'run.sqlite'));
        const before = await snapshot();
        const run = step === 'preview' ? planCleanup : executeCleanup;
        const task = duringClose(join(dir, name), pass + (recheck ? 2 : 0), fault,
          signal => run({ ...options, signal }));
        if (step === 'preview' && fault === 'close') {
          const report = await task;
          const entry = report.entries.find(e => e.run_id === id);
          assert.equal(report.scan_complete, false);
          assert.equal(report.totals.candidates, 0);
          assert.equal(entry.decision, 'protected');
          assert.equal(entry.reason, 'unreadable');
        } else if (recheck) {
          const report = await task;
          assert.equal(report.status, 'partial');
          assert.equal(report.scan_complete, true);
          assert.equal(report.totals.failed, 1);
          assert.equal(report.totals.deleted_runs, 0);
          const entry = report.entries.find(e => e.run_id === id);
          assert.equal(entry.outcome, 'failed');
          assert.equal(entry.reason, 'storage_error');
          assert.equal(entry.receipt_path, null);
        } else {
          await assert.rejects(task, error => {
            assert.equal(error.code, 'STORAGE_ERROR');
            assert.equal(error.cause.errors.length, fault === 'read and close' ? 2 : 1);
            assert.doesNotMatch(JSON.stringify(error.cause.errors), /private .* detail/);
            return true;
          });
        }
        assert.deepEqual(await snapshot(), before);
        assert.equal((await readRun(id, options)).status, 'success');
        if (peer) assert.equal((await readRun(peer, options)).status, 'success');
        await assert.rejects(readdir(join(options.data_dir, 'cleanup')), { code: 'ENOENT' });
        assert.equal((await executeCleanup(options)).totals.deleted_runs, peer ? 2 : 1);
        assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
      });
    }
  }
}
