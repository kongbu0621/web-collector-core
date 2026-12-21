import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp, readFile, readdir, realpath, rm, stat} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {fixture, source} from './fixture.mjs';

const storage = e => e.code === 'STORAGE_ERROR' && !e.message.includes('private fixture detail');
async function setup(t) {
  const data_dir = await realpath(await mkdtemp(join(tmpdir(), 's56-admission-')));
  t.after(() => rm(data_dir, {recursive: true, force: true}));
  const site = await fixture();
  t.after(site.close);
  const request = {schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok']};
  const config = source({respect_robots_txt: false, limits: {min_interval_ms: 0, http_timeout_ms: 10000}});
  return {site, data_dir, runs: join(data_dir, 'runs'),
    start: pause_signal => collect(request, {source: config, data_dir, pause_signal})};
}

async function outputs(folder) {
  return Promise.all(['run.sqlite', 'state.json', 'records.jsonl', 'events.jsonl'].map(async name => {
    const path = join(folder, name);
    return [(await stat(path, {bigint: true})).ino, await readFile(path)];
  }));
}

// A visible directory entry can survive a failed sync. Keep the fault active
// for a second invocation, then verify the original run can still finish.
for (const parent of ['root', 'runs']) for (const phase of ['initial', 'paused']) {
  for (const fault of ['open', 'sync', 'close']) {
    test('A21 ' + phase + ' / ' + parent + ' directory ' + fault, {skip: process.platform === 'win32'}, async t => {
      const {data_dir, runs, start, site} = await setup(t);
      const target = parent === 'root' ? data_dir : runs;
      const paused = phase === 'paused' ? await Array.fromAsync(start(AbortSignal.abort())) : [];
      const {open} = fs.promises;
      let failures = 0, closes = 0;
      const fail = code => {
        failures++;
        throw Object.assign(new Error('private fixture detail'), {code});
      };
      fs.promises.open = async (path, ...args) => {
        if (path !== target) return open(path, ...args);
        if (fault === 'open') fail('EACCES');
        const file = await open(path, ...args), close = file.close.bind(file);
        if (fault === 'sync') file.sync = async () => fail('ENOSPC');
        file.close = async () => {
          await close();
          closes++;
          if (fault === 'close') fail('EIO');
        };
        return file;
      };
      syncBuiltinESMExports();
      let id;
      try {
        const delivered = [];
        const reject = stream => assert.rejects(Array.fromAsync(stream, e => delivered.push(e)), storage);
        if (!paused.length) await reject(start());
        [id] = await readdir(runs);
        const folder = join(runs, id);
        const before = await outputs(folder), summary = await readRun(id, {data_dir});
        assert.equal(summary.seq, paused.length);
        assert.equal(summary.resumable, true);
        await reject(resume(id, {data_dir}));
        assert.deepEqual(delivered, []);
        assert.deepEqual(site.hits, []);
        assert.equal(failures, paused.length ? 1 : 2);
        assert.equal(closes, fault === 'open' ? 0 : failures);
        assert.deepEqual(await outputs(folder), before);
        assert.deepEqual(await readRun(id, {data_dir}), summary);
      } finally { fs.promises.open = open; syncBuiltinESMExports(); }
      const rest = await Array.fromAsync(resume(id, {data_dir}));
      assert.equal(rest[0].type, paused.length ? 'run_resumed' : 'run_started');
      assert.equal(rest[0].seq, paused.length + 1);
      assert.equal(rest.at(-1).data.status, 'success');
      assert.equal(rest.at(-1).data.counts.records, 1);
      assert.equal(site.hits.length, 1);
      assert.deepEqual(await readRun(id, {data_dir}), rest.at(-1).data);
    });
  }
}

// An asynchronous stat can be stale by the time the caller receives it.
// Change the log in that interval, or at entry to a synchronous inspection.
for (const type of ['run_started', 'run_resumed', 'run_paused', 'run_finished']) {
  for (const committed of [false, true]) {
    test('A21 records conflict ' + (committed ? 'after ' : 'before ') + type, async t => {
      const {data_dir, runs, start, site} = await setup(t);
      const prior = type === 'run_resumed' ? await Array.fromAsync(start(AbortSignal.abort())) : [];
      const {appendEvent} = RunStore.prototype, {lstatSync} = fs, {lstat} = fs.promises;
      let active, target, id, seq, changed = false;
      function change(path) {
        if (!active || changed || path !== target || (active.seq === seq) !== committed) return;
        fs.writeFileSync(target, 'external change\n');
        changed = true;
      }
      const hook = t.mock.method(RunStore.prototype, 'appendEvent', async function (event, ...args) {
        if (event.type !== type) return appendEvent.call(this, event, ...args);
        id = event.run_id;
        seq = event.seq;
        target = join(runs, id, 'records.jsonl');
        active = this;
        try {
          // Also cover writers which never check outputs before starting.
          if (!committed && (type === 'run_started' || type === 'run_resumed')) change(target);
          return await appendEvent.call(this, event, ...args);
        } finally { active = undefined; }
      });
      fs.promises.lstat = async (path, ...args) => {
        const value = await lstat(path, ...args);
        change(path);
        return value;
      };
      fs.lstatSync = (path, ...args) => {
        change(path);
        return lstatSync(path, ...args);
      };
      syncBuiltinESMExports();
      const seen = [];
      try {
        const stream = prior.length ? resume(prior[0].run_id, {data_dir})
          : start(type === 'run_paused' ? AbortSignal.abort() : undefined);
        await assert.rejects(Array.fromAsync(stream, e => seen.push(e)), storage);
      } finally {
        hook.mock.restore();
        fs.promises.lstat = lstat;
        fs.lstatSync = lstatSync;
        syncBuiltinESMExports();
      }
      assert.equal(changed, true);
      assert.equal(await readFile(target, 'utf8'), 'external change\n');
      assert.equal(seen.some(e => e.type === type), false);
      const summary = await readRun(id, {data_dir});
      assert.equal(summary.seq, committed ? seq : seq - 1);
      assert.equal(summary.resumable, !(committed && type === 'run_finished'));
      assert.equal(summary.counts.records, type === 'run_finished' ? 1 : 0);
      assert.equal(site.hits.length, summary.counts.records);
      const report = await exportRun(id, {data_dir, format: 'json'});
      assert.equal(report.records, summary.counts.records);
      assert.equal(report.snapshot_seq, summary.seq);
      if (summary.resumable) {
        const rest = await Array.fromAsync(resume(id, {data_dir}));
        assert.equal(rest[0].seq, summary.seq + 1);
        assert.equal(rest.at(-1).data.status, 'success');
      } else assert.equal(summary.status, 'success');
      assert.equal(site.hits.length, 1);
    });
  }
}
