import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { collect, CollectorError, executeCleanup, exportRun, planCleanup, resume, validateConfig } from '../dist/index.js';
import { decideRun } from '../dist/core/run-decision.js';
import { fixture, source } from './fixture.mjs';

const config = source({ respect_robots_txt: false });
const event = (rows, kind) => rows.find(row => row.type === kind);
const page = rows => event(rows, 'page_result').data;
const summary = rows => rows.at(-1).data;
const swap = (rows, a, b) => {
  const i = rows.indexOf(event(rows, a)), j = rows.indexOf(event(rows, b));
  [rows[i], rows[j]] = [rows[j], rows[i]];
};
let root, site;
const histories = {};
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'collector-confirm-'));
  site = await fixture();
  for (const name of ['success', 'failed', 'paused']) {
    const control = new AbortController();
    const request = { schema_version: '4', source_id: 'fixture',
      seed_urls: [site.base + (name === 'failed' ? '/status/404' : '/ok')] };
    const rows = [];
    for await (const row of collect(request, { data_dir: root, source: config, pause_signal: control.signal })) {
      rows.push(row);
      if (name === 'paused' && row.type === 'record_committed') control.abort();
    }
    assert.equal(summary(rows).status, name === 'paused' ? null : name);
    assert.equal((await exportRun(rows[0].run_id, { data_dir: root, format: 'jsonl' })).records, name === 'failed' ? 0 : 1);
    histories[name] = rows;
  }
});
after(async () => { await site?.close(); if (root) await rm(root, { recursive: true, force: true }); });

function changed(name, mutate) {
  const rows = structuredClone(histories[name]);
  mutate(rows);
  rows.forEach((e, i) => { e.seq = i + 1; });
  summary(rows).seq = rows.length;
  return rows;
}

// Keep duplicated state in agreement. Detect faults by their meaning, not
// merely a mismatch between a page and its event, or a hole in the sequence.
async function snapshot(name, mutate) {
  const rows = changed(name, mutate), id = rows[0].run_id;
  const data_dir = await mkdtemp(join(root, 'case-')), dir = join(data_dir, 'runs', id);
  await cp(join(root, 'runs', id), dir, { recursive: true });
  const path = join(dir, 'run.sqlite'), db = new DatabaseSync(path);
  try {
    db.exec('DELETE FROM events');
    const insert = db.prepare('INSERT INTO events(seq,json) VALUES(?,?)');
    for (const row of rows) insert.run(row.seq, JSON.stringify(row));
    const output = event(rows, 'page_result');
    if (output) db.prepare('UPDATE jobs SET result=?').run(JSON.stringify(output.data));
    else db.exec('UPDATE jobs SET reported=0');
    db.prepare('UPDATE jobs SET last_attempt=?').run(JSON.stringify(event(rows, 'attempt_result')));
    if (!event(rows, 'record_committed')) db.exec('UPDATE records SET acknowledged=0');
    db.prepare("UPDATE meta SET value=? WHERE key='lifecycle'").run(JSON.stringify(summary(rows)));
  } finally { db.close(); }
  return { id, data_dir, dir, path };
}

const commonFaults = {
  'non-success HTTP status': rows => { page(rows).http_status = 503; },
  'missing HTTP status': rows => { page(rows).http_status = null; },
  'record before validation': rows => swap(rows, 'record_committed', 'attempt_result'),
  'record after page': rows => swap(rows, 'record_committed', 'page_result'),
  'negative discovery counter': rows => { page(rows).discovery.duplicates = summary(rows).discovery.duplicates = -1; },
  'success despite lost pagination': rows => { page(rows).discovery.pagination_rejected = summary(rows).discovery.pagination_rejected = 1; },
};
const faults = {
  ...commonFaults,
  'unreported successful page': rows => rows.splice(rows.indexOf(event(rows, 'page_result')), 1),
  'unacknowledged completed record': rows => rows.splice(rows.indexOf(event(rows, 'record_committed')), 1),
};
const failed = {
  'missing page error': rows => { page(rows).error = null; summary(rows).errors = {}; },
  'contradictory error backend': rows => { page(rows).error.backend = 'chromium'; },
  'failure contradicting attempted backend': rows => { page(rows).backend = page(rows).error.backend = 'chromium'; },
  'contradictory error ordinal': rows => { page(rows).error.attempt_count++; },
  'failed page marked valid': rows => { page(rows).validation = 'valid'; },
};
for (const [name, cases] of [['success', faults], ['failed', failed]]) {
  for (const [label, mutate] of Object.entries(cases)) test('export and cleanup reject ' + label, async () => {
    const { data_dir, id, path } = await snapshot(name, mutate);
    const before = await readFile(path), options = { data_dir, run_ids: [id], retain_days: 0 };
    await assert.rejects(exportRun(id, { data_dir, format: 'json' }), { code: 'STORAGE_ERROR' });
    assert.equal((await readdir(data_dir)).includes('exports'), false);
    assert.equal((await planCleanup(options)).entries.find(row => row.run_id === id).reason, 'invalid_journal');
    assert.equal((await executeCleanup(options)).totals.deleted_runs, 0);
    assert.deepEqual(await readFile(path), before);
  });
}

for (const label of ['record before validation', 'record after page', 'non-success HTTP status']) {
  test('resume rejects ' + label + ' before output repair', async () => {
    const { id, data_dir, dir } = await snapshot('paused', faults[label]);
    const path = join(dir, 'events.jsonl'), before = await readFile(path), hits = site.hits.length;
    const events = [];
    await assert.rejects(async () => {
      for await (const row of resume(id, { data_dir })) events.push(row);
    }, { code: 'STORAGE_ERROR' });
    assert.deepEqual(events, []);
    assert.equal(site.hits.length, hits);
    assert.deepEqual(await readFile(path), before);
  });
}

async function consume(rows, exitCode = 0) {
  const dir = await mkdtemp(join(root, 'consumer-'));
  const input = join(dir, 'source.json'), cli = join(dir, 'events.mjs');
  await writeFile(input, JSON.stringify(config));
  await writeFile(cli, 'for (const e of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(e)); process.exitCode = ' + exitCode + ';');
  const proc = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['examples/python-consumer.py', '--cli', cli, '--data-dir', dir, '--source', input],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(proc.error);
  return proc;
}

const clientFaults = {
  ...commonFaults,
  'negative record count': rows => { page(rows).record_count = -1; },
  'record on declared empty page': rows => { page(rows).validation = 'valid_empty'; page(rows).record_count = 0; },
  'record for different response': rows => { event(rows, 'record_committed').data.url += '?unrelated'; },
  'success marked invalid': rows => { page(rows).validation = 'invalid'; },
  'fictitious additional rows': rows => { page(rows).record_count++; },
  'missing discovery totals': rows => { page(rows).discovery.duplicates = 1; },
};
for (const [label, mutate] of Object.entries(clientFaults)) test('Python refuses exit zero with ' + label, async () => {
  assert.equal((await consume(histories.success)).status, 0);
  assert.notEqual((await consume(changed('success', mutate))).status, 0);
});

for (const [label, mutate] of Object.entries({
  ...failed,
  'contradictory attempt error': rows => { event(rows, 'attempt_result').data.error.backend = 'chromium'; },
})) test('Python rejects failure stream with ' + label, async () => {
  const control = await consume(histories.failed, 4);
  assert.equal(control.status, 4);
  assert.equal(JSON.parse(control.stderr.trim()).status, 'failed');
  const invalid = await consume(changed('failed', mutate), 4);
  assert.notEqual(invalid.status, 4);
  assert.match(invalid.stderr, /Invalid (attempt|page|failed page)/);
});

for (const scope of ['page', 'batch']) test('rounded elapsed time does not override the ' + scope + ' budget', () => {
  const limits = validateConfig(config).limits;
  const current = structuredClone(summary(histories.failed));
  current.errors = { BUDGET_EXCEEDED: 1 };
  current.elapsed_ms = limits.run_timeout_ms;
  const effectiveFailure = scope === 'batch' ? new CollectorError('BUDGET_EXCEEDED', 'batch', 'No more attempts.') : undefined;
  if (scope === 'batch') {
    current.counts.failed_pages = 0;
    current.counts.pending_pages = 1;
  }
  const decide = failure => decideRun({ phase: 'before_commit', limits, current, effectiveFailure: failure,
    elapsedMs: current.elapsed_ms, nextSeq: current.seq, finishedAt: current.finished_at }).summary;
  assert.equal(decide(effectiveFailure).stop_reason, scope === 'batch' ? 'max_total_attempts' : 'page_budget');
  if (scope === 'page') assert.equal(decide(new CollectorError('BUDGET_EXCEEDED', 'strategy', 'Attempts exhausted.')).stop_reason, 'page_budget');
  assert.equal(decide(new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Expired.')).stop_reason, 'run_timeout');
});
