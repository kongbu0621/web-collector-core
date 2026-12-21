import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, CollectorError, exportRun, pageSchema, readRun, resume } from '../dist/index.js';
import { emptyDiscovery } from '../dist/adapters/discover.js';
import { TimeBudget } from '../dist/core/time-budget.js';
import { RunStore } from '../dist/storage/run-store.js';
import { fixture, source } from './fixture.mjs';

const storage = { code: 'STORAGE_ERROR' };
const proto = RunStore.prototype;
const { appendEvent, commitPage } = proto;
const budget = (page, stage) => {
  page.error = new CollectorError('BUDGET_EXCEEDED', stage, 'Injected limit.').toJSON(page.attempt_count, page.backend);
  page.validation = 'not_run';
};

async function setup(t, path, limits = {}) {
  const site = await fixture(), data_dir = await mkdtemp(join(tmpdir(), 'rf3-failure-'));
  t.after(async () => { await site.close(); await rm(data_dir, { recursive: true, force: true }); });
  const config = source({ respect_robots_txt: false, limits: { min_interval_ms: 0, run_timeout_ms: 60000,
    retry_transient_errors: true, retry_base_ms: 1, ...limits } });
  const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/ok', site.base + path] };
  const seen = [];
  async function drain() {
    for await (const event of collect(request, { data_dir, source: config })) seen.push(event);
  }
  const root = () => join(data_dir, 'runs', seen[0].run_id);
  const log = async () => (await readFile(join(root(), 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const report = () => exportRun(seen[0].run_id, { data_dir, format: 'json' });
  return { site, data_dir, seen, drain, root, log, report };
}

// A permanent error still wins when it uses the very last attempt.
for (const path of ['/status/404', '/invalid']) {
  for (const fault of ['strategy', 'strategy at cap', 'runtime', 'validation']) {
    test('RF3 failed page rolls back ' + path + ' ' + fault, async t => {
      const ctx = await setup(t, path, fault === 'strategy at cap' ? { max_total_attempts: 2 } : {});
      const { seen, data_dir, site } = ctx;
      let receipt;
      t.mock.method(proto, 'commitPage', function (page, records, batch, fact, ...rest) {
        if (page.error) {
          receipt = fact;
          if (fault === 'validation') page.validation = page.validation === 'invalid' ? 'not_run' : 'invalid';
          else budget(page, fault.split(' ')[0]);
          pageSchema.parse(page);
        }
        return commitPage.call(this, page, records, batch, fact, ...rest);
      });
      await assert.rejects(ctx.drain(), storage);
      t.mock.restoreAll();
      assert.equal(receipt.committed, false);
      assert.equal(receipt.derived, 0);
      assert.equal(seen.at(-1).type, 'attempt_result');
      const id = seen[0].run_id, state = await readRun(id, { data_dir });
      assert.equal(state.counts.pending_pages, 1);
      assert.equal(state.counts.failed_pages, 0);
      assert.deepEqual(state.errors, {});
      assert.deepEqual(await ctx.log(), seen);
      assert.equal((await ctx.report()).records, 1);
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
      assert.equal(rest[0].seq, state.seq + 1);
      assert.deepEqual(rest[1].data.error, seen.at(-1).data.error);
      assert.equal(rest[1].data.validation, path === '/invalid' ? 'invalid' : 'not_run');
      assert.equal(rest.at(-1).data.stop_reason, 'page_failures');
      assert.deepEqual(await ctx.log(), [...seen, ...rest]);
      assert.equal((await ctx.report()).records, 1);
      assert.equal(site.hits.length, 2);
    });
  }
}

// Stop after P1 or P2. Change both copies if delivered. No ending exists
// whose error counts could independently expose the inconsistent page.
for (const delivered of [false, true]) {
  for (const fault of ['message', 'retryable', 'strategy', 'validation', 'discovery']) {
    test('RF3 failed page journal ' + fault + ' reported=' + delivered, async t => {
      const { seen, data_dir, site, drain, root, report } = await setup(t, '/status/404');
      t.mock.method(proto, 'appendEvent', function (event, ...args) {
        if (event.type === 'run_finished' || (!delivered && event.type === 'page_result' && event.data.error))
          throw new CollectorError('STORAGE_ERROR', 'storage', 'Interrupted.');
        return appendEvent.call(this, event, ...args);
      });
      await assert.rejects(drain(), storage);
      t.mock.restoreAll();
      assert.equal(seen.at(-1).type, delivered ? 'page_result' : 'attempt_result');
      assert.equal((await report()).records, 1);
      const file = join(root(), 'run.sqlite'), db = new DatabaseSync(file);
      try {
        const page = JSON.parse(db.prepare("SELECT result FROM jobs WHERE status='failed'").get().result);
        if (fault === 'message') page.error.message += 'different';
        if (fault === 'retryable') page.error.retryable = true;
        if (fault === 'strategy') budget(page, fault);
        if (fault === 'validation') page.validation = 'invalid';
        if (fault === 'discovery') page.discovery.pagination_loops++;
        pageSchema.parse(page);
        db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(page), page.request_id);
        if (delivered) {
          const event = { ...seen.at(-1), data: page };
          db.prepare('UPDATE events SET json=? WHERE seq=?').run(JSON.stringify(event), event.seq);
        }
      } finally { db.close(); }
      const id = seen[0].run_id, before = await readFile(file);
      await assert.rejects(readRun(id, { data_dir }), storage);
      await assert.rejects(report(), storage);
      await assert.rejects(RunStore.retentionInfo(id, data_dir), storage);
      await assert.rejects(resume(id, { data_dir }).next(), storage);
      assert.deepEqual(await readFile(file), before);
      assert.equal(site.hits.length, 2);
    });
  }
}

// Try to settle an attempt directly, before retry, cooldown or resume.
for (const status of [429, 503]) for (const strategy of [false, true]) {
  test('RF3 rejects premature page for ' + status + ' strategy=' + strategy, async t => {
    const { site, data_dir, seen, drain, report } = await setup(t, '/status/' + status,
      status === 429 ? { max_attempts_per_request: 1 } : {});
    const receipt = { committed: false, derived: 0 };
    let rejected;
    t.mock.method(proto, 'appendEvent', async function (event, ...args) {
      const result = await appendEvent.call(this, event, ...args);
      if (event.type === 'attempt_result' && event.data.error && !rejected) {
        const { request_id, backend, attempt_count, error } = event.data;
        const url = this.job(request_id).url;
        const page = { request_id, url, final_url: url, depth: 0, backend, attempt_count, http_status: status,
          page_status: 'failed', validation: 'not_run', discovery: emptyDiscovery(), record_count: 0, error };
        if (strategy) budget(page, 'strategy');
        pageSchema.parse(page);
        try { await this.commitPage(page, [], undefined, receipt); }
        catch (e) { rejected = e.code; }
        if (!rejected) throw new Error('The premature page was committed');
      }
      return result;
    });
    await drain();
    assert.equal(rejected, 'STORAGE_ERROR');
    assert.deepEqual(receipt, { committed: false, derived: 0 });
    const end = seen.at(-1).data;
    assert.equal(end.stop_reason, status === 429 ? 'rate_limited' : 'page_budget');
    assert.equal(end.counts.failed_pages, Number(status === 503));
    assert.equal(site.hits.length, status === 429 ? 2 : 4);
    assert.deepEqual(await readRun(end.run_id, { data_dir }), end);
    assert.equal((await report()).records, 1);
  });
}

for (const mode of ['per request', 'total', 'deadline', 'rate limit']) {
  test('RF3 genuine budget after a failed attempt ' + mode, async t => {
    const limited = mode === 'rate limit';
    const { site, data_dir, seen, drain, report, log } = await setup(t, limited ? '/status/429' : '/status/503',
      mode === 'total' ? { max_total_attempts: 2 } : mode === 'deadline' ? {} : { max_attempts_per_request: 1 });
    if (mode === 'deadline') {
      const { check } = TimeBudget.prototype;
      let clock;
      t.mock.method(TimeBudget.prototype, 'check', function () { clock = this; return check.call(this); });
      t.mock.method(proto, 'appendEvent', async function (event, ...args) {
        const result = await appendEvent.call(this, event, ...args);
        if (event.type === 'attempt_result' && event.data.error) clock.expire();
        return result;
      });
    }
    await drain();
    const id = seen[0].run_id;
    if (limited) {
      assert.equal(seen.at(-1).type, 'run_paused');
      assert.equal(seen.at(-1).data.counts.failed_pages, 0);
      const until = Date.parse(seen.at(-1).data.not_before);
      t.mock.method(Date, 'now', () => until);
      const rest = await Array.fromAsync(resume(id, { data_dir }));
      assert.deepEqual(rest.map(e => e.type), ['run_resumed', 'page_result', 'run_finished']);
      seen.push(...rest);
    }
    const page = seen.at(-2).data, end = seen.at(-1).data;
    assert.equal(page.error.code, 'BUDGET_EXCEEDED');
    assert.equal(page.error.stage, mode === 'deadline' ? 'runtime' : 'strategy');
    assert.equal(end.stop_reason, mode === 'deadline' ? 'run_timeout' : 'page_budget');
    assert.deepEqual(end.errors, { BUDGET_EXCEEDED: 1 });
    assert.deepEqual(await readRun(id, { data_dir }), end);
    assert.deepEqual(await log(), seen);
    assert.equal((await report()).records, 1);
    assert.equal(site.hits.length, 2);
  });
}
