import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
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

function jsonLines(bytes, label) {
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

// Check full CLI output from the start of the run, including any resumed suffix.
// Read the two output files before opening the journal through the public API.
export async function checkDelivery(stdout, dataDir, { eventSchema, readRun }, { paused = false, resumeAfter = 0 } = {}) {
  const events = jsonLines(stdout, 'CLI output');
  for (const event of events) eventSchema.parse(event);
  const terminal = paused ? 'run_paused' : 'run_finished';
  const { id, summary, records } = checkRun(events, terminal);
  const lifecycle = events.filter(e => e.type.startsWith('run_')).map(e => e.type);
  if (resumeAfter) {
    assert.deepEqual(lifecycle, ['run_started', 'run_paused', 'run_resumed', 'run_finished']);
    assert.equal(events[resumeAfter - 1]?.type, 'run_paused');
    const resumed = events[resumeAfter];
    assert.equal(resumed?.type, 'run_resumed');
    assert.equal(resumed.data.previous_state, 'paused');
    assert.equal(resumed.data.config_hash, events[0].data.config_hash);
  } else assert.deepEqual(lifecycle, ['run_started', terminal]);
  assert.deepEqual(summary.output, { events: `runs/${id}/events.jsonl`, records: `runs/${id}/records.jsonl` });
  for (const [name, expected] of Object.entries({ events, records })) {
    const file = name + '.jsonl';
    const bytes = await readFile(join(dataDir, 'runs', id, file));
    assert.deepEqual(jsonLines(bytes, file), expected, file + ' differs from CLI output');
  }
  assert.deepEqual(await readRun(id, { data_dir: dataDir }), summary, 'Journal differs from CLI summary');
  return events;
}
