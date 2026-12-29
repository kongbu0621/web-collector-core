import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { decodeJson } from './install-browsers.mjs';

// promisified execFile owns the timeout, output cap and child lifetime. Watch
// complete byte lines only until the first commit, then check the entire buffer
// (including anything written after SIGINT) with checkDelivery.
export async function pauseAfterRecord(task) {
  const { child } = task;
  let pending = Buffer.alloc(0), interrupted = false, failure;
  const observe = chunk => {
    try {
      pending = Buffer.concat([pending, chunk]);
      for (let end; (end = pending.indexOf(10)) >= 0;) {
        const event = decodeJson(pending.subarray(0, end), 'pause output', false);
        pending = pending.subarray(end + 1);
        if (event.type === 'record_committed') {
          child.stdout.off('data', observe);
          interrupted = child.kill('SIGINT');
          return;
        }
      }
    } catch (error) {
      failure = error;
      child.stdout.off('data', observe);
      child.kill('SIGKILL');
    }
  };
  child.stdout.on('data', observe);
  try {
    await task;
  } catch (error) {
    if (failure) throw failure;
    if (error.code !== 5 || !interrupted) throw error;
    return error.stdout;
  } finally {
    child.stdout.off('data', observe);
  }
  throw failure ?? new Error('Expected a pause after the first committed record');
}

export function jsonLines(bytes, label) {
  const rows = [];
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, start);
    assert.ok(end >= 0, 'Truncated ' + label);
    rows.push(decodeJson(bytes.subarray(start, end), label, false));
    start = end + 1;
  }
  return rows;
}

export function checkRun(events, terminal = 'run_finished') {
  assert.equal(events[0]?.type, 'run_started');
  assert.equal(events.at(-1).type, terminal);
  const id = events[0].run_id, summary = events.at(-1).data;
  assert.ok(id && events.every((e, i) => e.run_id === id && e.seq === i + 1));
  assert.equal(summary.run_id, id);
  assert.equal(summary.seq, events.length);
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.equal(records.length, summary.counts.records);
  assert.ok(records.every(record => record.run_id === id));
  return { id, summary, records };
}

// Read the actual bytes with the consumer's CSV parser. These pagination
// fixtures have no source record ID and need no display-only ID escapes.
function checkPagedCsv(bytes, records) {
  const columns = ['schema_version', 'run_id', 'record_key', 'source_id', 'source_record_id',
    'url', 'collected_at', 'published_at', 'content_hash'];
  const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-IB', '-c', `
import csv, io, json, sys
with io.TextIOWrapper(sys.stdin.buffer, encoding='utf-8', newline='') as stream:
    print(json.dumps(list(csv.reader(stream, strict=True))))
`], { input: bytes, timeout: 10000, stdio: 'pipe' });
  const [header, ...rows] = decodeJson(output, 'CSV rows', false);
  assert.deepEqual(header, [...columns, 'record_json']);
  assert.equal(rows.length, records.length);
  for (const [i, row] of rows.entries()) {
    const record = records[i];
    assert.equal(record.source_record_id, null);
    assert.deepEqual(row.slice(0, -1), columns.map(key => record[key] ?? ''));
    assert.deepEqual(decodeJson(Buffer.from(row.at(-1)), 'CSV record_json', false), record);
  }
}

// A valid digest binds the report to the file, but both can describe the
// wrong records. Compare all three formats with the original CLI delivery.
export function checkPagedExport(data, { id, summary, records }, format, report) {
  const name = report.export_id + '.' + format;
  assert.ok(report.run_id === id && report.snapshot_seq === summary.seq &&
    report.run_state === summary.lifecycle_state && report.run_status === summary.status &&
    report.coverage === summary.coverage && report.records === records.length &&
    report.format === format && report.csv_formula_escaped === (format === 'csv') &&
    report.path === 'exports/' + id + '/' + name, 'Export report differs from delivery');
  const file = join(data, 'exports', id, name);
  assert.ok(lstatSync(file).isFile(), 'Expected regular export file');
  const bytes = readFileSync(file);
  assert.ok(report.bytes === bytes.length && report.sha256 === createHash('sha256').update(bytes).digest('hex'),
    'Export file differs from report');
  try {
    if (format === 'csv') checkPagedCsv(bytes, records);
    else {
      const rows = format === 'jsonl' ? jsonLines(bytes, 'JSONL export') : decodeJson(bytes, 'JSON export', false);
      assert.deepEqual(rows, records);
    }
  } catch {
    // Do not include raw records, parser output or local paths in CI errors.
    throw new Error('Export records differ from delivery: ' + format);
  }
  return name;
}

// readRun validates the journal and returns the summary. Compare individual
// deliveries too, since the CLI and both JSONL projections can agree on an
// incorrect event without changing the final counts.
export function checkJournal(dir, events, records) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT seq, CAST(json AS BLOB) AS body FROM events ORDER BY seq').all();
    assert.equal(rows.length, events.length, 'SQLite event count');
    for (const [i, row] of rows.entries()) {
      assert.equal(row.seq, events[i].seq, 'SQLite event sequence');
      assert.deepEqual(decodeJson(row.body, 'SQLite event', false), events[i], 'SQLite event ' + row.seq);
    }
    const saved = db.prepare('SELECT CAST(json AS BLOB) AS body FROM records WHERE acknowledged=1 ORDER BY id').all();
    assert.deepEqual(saved.map(row => decodeJson(row.body, 'SQLite record', false)), records, 'SQLite record delivery');
  } finally { db.close(); }
}

// The installed CLI can return a valid summary even if a projection was lost.
// Reconcile each run with both projections and SQLite before reading it back.
export function storedRun(runs, id) {
  const dir = join(runs, id);
  assert.ok(lstatSync(dir).isDirectory());
  for (const name of ['events.jsonl', 'records.jsonl', 'state.json', 'run.sqlite'])
    assert.ok(lstatSync(join(dir, name)).isFile());
  const events = jsonLines(readFileSync(join(dir, 'events.jsonl')), 'events');
  const { summary, records } = checkRun(events);
  assert.equal(summary.run_id, id);
  assert.deepEqual(jsonLines(readFileSync(join(dir, 'records.jsonl')), 'records'), records);
  assert.deepEqual(decodeJson(readFileSync(join(dir, 'state.json')), 'state', false), summary);
  checkJournal(dir, events, records);
  return { events, summary, records };
}

export async function checkReinstalledHistory(data, history, inspect) {
  const runs = join(data, 'runs');
  const ids = history.map(run => run.summary.run_id);
  assert.ok(ids.length && new Set(ids).size === ids.length &&
    isDeepStrictEqual(ids.toSorted(), readdirSync(runs).sort()), 'Reinstalled run inventory differs');
  let inspected = 0;
  for (const [i, expected] of history.entries()) {
    // Keep local data, run IDs and command output out of CI diagnostics.
    try {
      const actual = storedRun(runs, ids[i]);
      assert.deepEqual(actual.summary, expected.summary);
      assert.deepEqual(actual.records, expected.records);
      // The Python example delivers records and summaries without the event stream.
      if (expected.events) assert.deepEqual(actual.events, expected.events);
      assert.deepEqual(decodeJson(await inspect(ids[i]), 'inspect', false), expected.summary);
      inspected++;
    } catch {
      throw new Error('Reinstalled consumer failed to verify run ' + (i + 1));
    }
  }
  return inspected;
}

// Check full CLI output from the start of the run, including any resumed suffix.
export async function checkDelivery(stdout, dataDir, { eventSchema, readRun },
  { paused = false, resumeAfter = 0, interrupted = false } = {}) {
  const events = jsonLines(stdout, 'CLI output');
  for (const event of events) eventSchema.parse(event);
  const terminal = paused ? 'run_paused' : 'run_finished';
  const { id, summary, records } = checkRun(events, terminal);
  const lifecycle = events.filter(e => e.type.startsWith('run_')).map(e => e.type);
  assert.ok(Number.isSafeInteger(resumeAfter) && resumeAfter >= 0);
  if (resumeAfter || interrupted) {
    assert.ok(!paused && resumeAfter > 0);
    assert.deepEqual(lifecycle, interrupted ? ['run_started', 'run_resumed', 'run_finished']
      : ['run_started', 'run_paused', 'run_resumed', 'run_finished']);
    assert.equal(events[resumeAfter - 1]?.type, interrupted ? 'attempt_started' : 'run_paused');
    const resumed = events[resumeAfter];
    assert.equal(resumed?.type, 'run_resumed');
    assert.equal(resumed.data.previous_state, interrupted ? 'running' : 'paused');
    assert.equal(resumed.data.config_hash, events[0].data.config_hash);
  } else assert.deepEqual(lifecycle, ['run_started', terminal]);
  assert.deepEqual(summary.output, { events: `runs/${id}/events.jsonl`, records: `runs/${id}/records.jsonl` });
  const dir = join(dataDir, 'runs', id);
  for (const [name, expected] of Object.entries({ events, records })) {
    const file = name + '.jsonl';
    const bytes = await readFile(join(dir, file));
    assert.deepEqual(jsonLines(bytes, file), expected, file + ' differs from CLI output');
  }
  assert.deepEqual(decodeJson(await readFile(join(dir, 'state.json')), 'state.json', false), summary, 'state.json differs from CLI summary');
  assert.deepEqual(await readRun(id, { data_dir: dataDir }), summary, 'Journal differs from CLI summary');
  checkJournal(dir, events, records);
  return events;
}
