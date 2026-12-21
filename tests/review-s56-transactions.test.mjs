import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {collect, exportRun, readRun, resume} from '../dist/index.js';
import {RunStore} from '../dist/storage/run-store.js';
import {fixture, source} from './fixture.mjs';

const lines = async path => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
const data = (events, type) => events.filter(e => e.type === type).map(e => e.data);

// A temporary trigger marks the exact write. It never throws, changes the
// journal or performs a second write. Inject the denial only at the filesystem
// boundary so that the test also works for a privileged process.
async function interrupt(t, root, cut, ordinal, drain) {
  const counter = cut === 'counter' || cut === 'after counter';
  const when = counter ? "UPDATE OF value ON meta WHEN NEW.key='network_requests'"
    : cut === 'page' ? 'UPDATE OF status ON jobs'
      : "INSERT ON events WHEN json_extract(NEW.json,'$.type')='" + cut + "'";
  const transaction = RunStore.prototype.transaction, access = fs.accessSync;
  let id, count = 0, denied = false, pending = false;
  const hook = t.mock.method(RunStore.prototype, 'transaction', function (...args) {
    if (!id) {
      id = this.run_id;
      const db = this.db;
      db.function('mark_write', () => {
        if (++count === ordinal) {
          if (cut === 'after counter') pending = true;
          else denied = true;
        }
        return 0;
      });
      db.exec('CREATE TEMP TRIGGER observe_write AFTER ' + when + ' BEGIN SELECT mark_write(); END');
      if (cut === 'after counter') {
        const exec = db.exec;
        db.exec = function (sql) {
          const value = exec.call(this, sql);
          if (pending && sql === 'COMMIT') denied = true;
          return value;
        };
      }
    }
    return transaction.apply(this, args);
  });
  fs.accessSync = (path, mode) => {
    if (denied && path === root && (mode & fs.constants.W_OK))
      throw Object.assign(new Error('private directory detail'), {code: 'EACCES'});
    return access(path, mode);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(drain, e => e.code === 'STORAGE_ERROR' && !e.message.includes('private directory detail'));
  } finally {
    fs.accessSync = access;
    syncBuiltinESMExports();
    hook.mock.restore();
  }
  assert.ok(denied);
  return id;
}

const beforeFirst = ['run_started', 'run_paused', 'run_resumed'];
const spent = ['counter', 'after counter', 'attempt_result', 'page'];
const committed = ['record_committed', 'page_result', 'run_finished'];

for (const cut of [...beforeFirst, 'attempt_started', ...spent, ...committed]) {
  for (const limit of spent.includes(cut) ? [1, 2] : [1]) {
    test('A21 root denial at ' + cut + ' / attempt limit ' + limit, async t => {
      const site = await fixture();
      t.after(site.close);
      const data_dir = await realpath(await mkdtemp(join(tmpdir(), 's56-transaction-')));
      t.after(() => rm(data_dir, {recursive: true, force: true}));
      const seed_urls = ['/ok?first', '/ok?second'].map(path => site.base + path);
      const request = {schema_version: '4', source_id: 'fixture', seed_urls};
      const config = source({schema_version: '4', respect_robots_txt: false,
        limits: {min_interval_ms: 0, max_attempts_per_request: limit, http_timeout_ms: 10000, run_timeout_ms: 60000},
        ...(cut === 'page' ? {} : {evidence: {raw: true, max_files: 3, max_bytes: 20000, retain_seconds: 3600}})});
      const options = {data_dir, source: config};
      if (cut === 'run_paused' || cut === 'run_resumed') options.pause_signal = AbortSignal.abort();
      const seen = cut === 'run_resumed' ? await Array.fromAsync(collect(request, options)) : [];
      const early = beforeFirst.includes(cut);
      const id = await interrupt(t, data_dir, cut, early || cut === 'run_finished' ? 1 : 2, async () => {
        const stream = seen.length ? resume(seen[0].run_id, {data_dir}) : collect(request, options);
        for await (const event of stream) seen.push(event);
      });
      const dir = join(data_dir, 'runs', id);
      const snapshot = await readRun(id, {data_dir});
      const saved = early ? 0 : committed.includes(cut) ? 2 : 1;
      const sent = early ? 0 : ['attempt_started', 'counter', 'after counter'].includes(cut) ? 1 : 2;
      const charged = Number(cut === 'after counter');
      assert.equal(snapshot.lifecycle_state, cut === 'run_resumed' ? 'paused' : 'running');
      assert.equal(snapshot.resumable, true);
      assert.equal(snapshot.seq, seen.length);
      assert.equal(snapshot.counts.attempts, early ? 0 : cut === 'attempt_started' ? 1 : 2);
      assert.equal(snapshot.counts.records, saved);
      assert.equal(snapshot.counts.succeeded_pages, saved);
      assert.equal(snapshot.counts.pending_pages, 2 - saved);
      assert.equal(snapshot.counts.network_requests, sent + charged);
      assert.equal(site.hits.length, sent);
      const db = new DatabaseSync(join(dir, 'run.sqlite'), {readOnly: true});
      try {
        assert.deepEqual(db.prepare('SELECT json FROM events ORDER BY seq').all().map(r => JSON.parse(r.json)), seen);
        assert.equal(db.prepare('SELECT count(*) AS n FROM records WHERE acknowledged=1').get().n,
          data(seen, 'record_committed').length);
        assert.equal(db.prepare('SELECT count(*) AS n FROM jobs WHERE reported=1').get().n,
          data(seen, 'page_result').length);
      } finally { db.close(); }
      assert.deepEqual(await lines(join(dir, 'events.jsonl')), seen);
      const prior = await lines(join(dir, 'records.jsonl'));
      assert.equal(prior.length, saved);
      const exported = async () => {
        const report = await exportRun(id, {data_dir, format: 'json'});
        return JSON.parse(await readFile(join(data_dir, report.path), 'utf8'));
      };
      assert.deepEqual(await exported(), prior);

      const rest = await Array.fromAsync(resume(id, {data_dir}));
      const all = [...seen, ...rest], end = await readRun(id, {data_dir});
      const records = data(all, 'record_committed'), pages = data(all, 'page_result');
      const exhausted = spent.includes(cut) && limit === 1;
      assert.deepEqual(end, rest.at(-1).data);
      assert.equal(end.status, exhausted ? 'partial' : 'success');
      assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i + 1));
      assert.deepEqual(await lines(join(dir, 'events.jsonl')), all);
      assert.deepEqual(await lines(join(dir, 'records.jsonl')), records);
      assert.deepEqual(await exported(), records);
      assert.deepEqual(records.slice(0, saved), prior);
      assert.deepEqual(records.map(r => r.url), seed_urls.slice(0, exhausted ? 1 : 2));
      assert.deepEqual(pages.map(p => p.url), seed_urls);
      assert.equal(pages[1].error?.code, exhausted ? 'BUDGET_EXCEEDED' : undefined);
      assert.equal(end.counts.attempts, 2 + Number(spent.includes(cut) && !exhausted));
      const repeated = !exhausted && (cut === 'attempt_result' || cut === 'page');
      const expected = ['/ok?first'];
      if (sent === 2 || !exhausted) expected.push('/ok?second');
      if (repeated) expected.push('/ok?second');
      assert.deepEqual(site.hits.map(h => h.url), expected);
      assert.equal(end.counts.network_requests, site.hits.length + charged);
    });
  }
}
