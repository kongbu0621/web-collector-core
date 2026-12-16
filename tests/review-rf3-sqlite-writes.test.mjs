import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, exportRun, readRun, resume } from '../dist/index.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';
import { discoveryFixture } from './discovery-fixture.mjs';

const missingEvent = 'BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE)';
const replaceEvent = (path, value) => `AFTER INSERT ON events BEGIN
  UPDATE events SET json=json_set(json,'${path}',${value}) WHERE seq=NEW.seq`;
const attempts = [
  ['missing start', 'attempt_started', missingEvent],
  ['missing charge', 'attempt_started', 'BEFORE UPDATE OF attempts ON jobs BEGIN SELECT RAISE(IGNORE)'],
  ['lost charge', 'attempt_started', 'AFTER UPDATE OF attempts ON jobs BEGIN UPDATE jobs SET attempts=0 WHERE id=NEW.id'],
  ['missing outcome', 'attempt_result', missingEvent],
  ['lost outcome', 'attempt_result', 'AFTER UPDATE OF last_attempt ON jobs BEGIN UPDATE jobs SET last_attempt=NULL WHERE id=NEW.id'],
];
const pages = [
  ['missing second record', 'P1', 'BEFORE INSERT ON records WHEN (SELECT count(*) FROM records)=1 BEGIN SELECT RAISE(IGNORE)'],
  ['replaced payload', 'P1', "AFTER INSERT ON records BEGIN UPDATE records SET json=json_set(json,'$.payload.title','changed') WHERE id=NEW.id"],
  ['lost earlier record', 'P1', 'AFTER UPDATE OF result ON jobs BEGIN DELETE FROM records WHERE id=1'],
  ['changed page', 'P1', "AFTER UPDATE OF result ON jobs BEGIN UPDATE jobs SET result=json_set(result,'$.record_count',1) WHERE id=NEW.id"],
  ['missing child', 'P1', 'BEFORE INSERT ON jobs BEGIN SELECT RAISE(IGNORE)', '/pages'],
  ['moved child', 'P1', 'AFTER INSERT ON jobs BEGIN UPDATE jobs SET position=position+1 WHERE id=NEW.id', '/pages'],
  ['reported child', 'P1', 'AFTER INSERT ON jobs BEGIN UPDATE jobs SET reported=1 WHERE id=NEW.id', '/pages'],
];
const acknowledgements = [
  ['missing record event', 'record_committed', missingEvent],
  ['changed record event', 'record_committed', replaceEvent('$.data.payload.title', "'changed'")],
  ['lost second flag', 'record_committed', 'AFTER UPDATE OF acknowledged ON records BEGIN UPDATE records SET acknowledged=0 WHERE id=NEW.id', '/items', 2],
  ['late record rewrite', 'record_committed', "AFTER UPDATE OF acknowledged ON records BEGIN UPDATE events SET json='{}' WHERE seq=(SELECT max(seq) FROM events)"],
  ['missing page event', 'page_result', missingEvent],
  ['changed page event', 'page_result', replaceEvent('$.data.record_count', 0)],
  ['lost page flag', 'page_result', 'AFTER UPDATE OF reported ON jobs BEGIN UPDATE jobs SET reported=0 WHERE id=NEW.id'],
  ['lost failure flag', 'page_result', 'AFTER UPDATE OF reported ON jobs BEGIN UPDATE jobs SET reported=0 WHERE id=NEW.id', '/status/404'],
];

const lines = async path => (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
for (const replay of [false, true]) {
  const cases = replay ? acknowledgements : [...attempts, ...pages, ...acknowledgements];
  for (const [name, target, sql, path = '/items', ordinal = 1] of cases) {
    test('RF3 SQLite ' + (replay ? 'replay ' : 'live ') + name, async t => {
      const discovery = path === '/pages', failed = path === '/status/404';
      const site = await (discovery ? discoveryFixture() : fixture());
      const data_dir = await mkdtemp(join(tmpdir(), 'rf3-sqlite-'));
      t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
      const config = source({ schema_version: '4', respect_robots_txt: false,
        limits: { min_interval_ms: 0, run_timeout_ms: 30000, http_timeout_ms: 5000 },
        ...(discovery ? { discovery: { next_selector: '.next' } } : {}) });
      if (path === '/items') config.extraction.item_selector = 'article';
      const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
      const seen = [], page = target === 'P1';
      const method = page ? 'commitPage' : 'appendEvent', original = RunStore.prototype[method];
      let receipt, interrupted = false, count = 0;
      // A temporary trigger changes the real SQLite write without throwing.
      // Install it only for the selected transaction on this writer.
      const mock = t.mock.method(RunStore.prototype, method, async function (...args) {
        if (receipt || (!page && args[0].type !== target) || ++count < ordinal) return original.apply(this, args);
        if (replay && !interrupted) {
          interrupted = true;
          throw new Error('stop before acknowledgement');
        }
        receipt = args[page ? 3 : 1];
        this.db.exec('CREATE TEMP TRIGGER change_write ' + sql + '; END');
        try { return await original.apply(this, args); }
        finally { this.db.exec('DROP TRIGGER change_write'); }
      });
      const drain = async stream => { for await (const e of stream) seen.push(e); };
      const storage = { code: 'STORAGE_ERROR' };
      await assert.rejects(drain(collect(request, { source: config, data_dir })), storage);
      const id = seen[0].run_id, dir = join(data_dir, 'runs', id);
      if (replay) {
        assert.equal(interrupted, true);
        assert.equal(receipt, undefined);
        await assert.rejects(drain(resume(id, { data_dir })), storage);
      }
      mock.mock.restore();
      assert.equal(receipt.committed, false);
      assert.equal(receipt.derived, 0);
      if (!page) {
        assert.equal(receipt.seq, seen.length + 1);
        assert.equal(receipt.accepted, false);
      }
      const beforeRequest = target === 'attempt_started';
      const retryPage = page || target === 'attempt_result';
      const saved = beforeRequest || retryPage || failed ? 0 : 2;
      assert.equal(site.hits.length, beforeRequest ? 0 : 1);
      const state = await readRun(id, { data_dir });
      assert.equal(state.resumable, true);
      assert.equal(state.counts.attempts, beforeRequest ? 0 : 1);
      assert.equal(state.counts.records, saved);
      assert.equal(state.counts.unique_pages, 1);
      assert.equal((await exportRun(id, { data_dir, format: 'json' })).records, saved);
      assert.deepEqual(await lines(join(dir, 'events.jsonl')), seen);
      assert.equal((await lines(join(dir, 'records.jsonl'))).length, saved);
      const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
      try {
        assert.deepEqual(db.prepare('SELECT json FROM events ORDER BY seq').all().map(r => JSON.parse(r.json)), seen);
        assert.equal(db.prepare('SELECT reported FROM jobs').get().reported, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM records WHERE acknowledged=1').get().n,
          seen.filter(e => e.type === 'record_committed').length);
      } finally { db.close(); }

      const rest = await Array.fromAsync(resume(id, { data_dir }));
      const all = [...seen, ...rest], records = await lines(join(dir, 'records.jsonl'));
      assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i + 1));
      assert.deepEqual(await lines(join(dir, 'events.jsonl')), all);
      assert.deepEqual(all.filter(e => e.type === 'record_committed').map(e => e.data), records);
      assert.equal(all.filter(e => e.type === 'page_result').length, discovery ? 3 : 1);
      assert.equal(site.hits.length, (discovery ? 3 : 1) + Number(retryPage));
      const end = await readRun(id, { data_dir });
      assert.deepEqual(end, rest.at(-1).data);
      assert.equal(end.status, failed ? 'failed' : 'success');
      assert.equal(records.length, failed ? 0 : discovery ? 3 : 2);
      const report = await exportRun(id, { data_dir, format: 'json' });
      assert.deepEqual(JSON.parse(await readFile(join(data_dir, report.path), 'utf8')), records);
    });
  }
}
