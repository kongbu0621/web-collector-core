import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { replayRound } from '../../.github/ci/stability-pages.mjs';
import { parseObserver, verifyArchive } from '../../scripts/verify-stability.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';

test('A29 replays twelve live pages and rejects contradictory journals and schedules', { timeout: 240000 }, async t => {
  const raw = await mkdtemp(join(tmpdir(), 'stability-check-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/stability.mjs', '--smoke'], {
    env: { ...process.env, COLLECTOR_STABILITY_EVIDENCE: raw }, timeout: 210000, encoding: 'buffer',
  });
  const [start, round, end] = parseObserver(stdout);
  assert.equal(start.smoke, true);
  assert.equal(round.pages, 12);
  assert.equal(end.rounds, 1);
  assert.throws(() => verifyArchive(stdout));
  assert.deepEqual(await readdir(raw), ['round-0.json']);
  const sample = decodeJson(await readFile(join(raw, 'round-0.json')), 'short workload', false);
  const run = value => replayRound(value, round, 0, start, new Set());
  run(sample);
  const indexed = items => ({ ...items, length: items.length, [items.length]: { status: 'failure' } });
  function syncState(s) {
    s.events[17].data = s.state;
    s.log[17] = s.events[17];
    s.sqlite.events[17].json = JSON.stringify(s.events[17]);
  }
  function setElapsed(s, ms) {
    s.state.elapsed_ms = ms;
    syncState(s);
  }
  // Put each result 10 ms after its GET. Delay the first start of each
  // source until its result. The budget must still cover those 10 ms
  // through delivery of the last record. All GETs share one offset.
  const buffered = structuredClone(sample);
  let request = 0;
  for (const [i, point] of buffered.trace.entries()) {
    const [id, seq] = point;
    const source = buffered.sources.find(s => s.events[0].data.source_id === id);
    const event = source.events[seq - 1];
    point[2] = 100 * (i + 1);
    if (event.type === 'attempt_result') {
      event.data.duration_ms = 10;
      source.log[seq - 1] = event;
      source.sqlite.events[seq - 1].json = JSON.stringify(event);
      buffered.requests[request++][2] = (point[2] - 10) * 1000 + 10000;
    }
  }
  for (const s of buffered.sources) {
    const times = buffered.trace.filter(t => t[0] === s.events[0].data.source_id);
    const end = buffered.trace.indexOf(times[2]);
    for (let j = buffered.trace.indexOf(times[1]); j < end; j++) buffered.trace[j][2] = times[2][2];
  }
  for (const s of buffered.sources) {
    const times = buffered.trace.filter(t => t[0] === s.events[0].data.source_id);
    setElapsed(s, times[15][2] - times[2][2] + 10);
  }
  const replayBuffered = () => replayRound(buffered, { ...round, elapsed_ms: 5400 }, 0, start, new Set());
  assert.deepEqual(replayBuffered(), { latestStart: buffered.trace[0][2], end: 5400 });
  for (const s of buffered.sources) {
    const budget = s.state.elapsed_ms;
    // A slow delivery of run_started cannot hide the timer that already
    // ran. Any of the three sources may give the earliest deadline.
    const terminal = buffered.trace.find(t => t[0] === s.events[0].data.source_id && t[1] === 18)[2];
    for (const latest of [0, 1, 99, 100, 101]) {
      setElapsed(s, terminal - latest + 1);
      assert.equal(replayBuffered().latestStart, Math.min(latest, buffered.trace[0][2]));
    }
    setElapsed(s, budget - 1);
    assert.throws(replayBuffered, /Serial attempts/);
    setElapsed(s, budget);
  }
  for (const [i, source] of sample.sources.entries()) {
    // Match all copies of the terminal state, including the SQLite event.
    // Each of four attempts can dispatch at most 200 browser requests.
    if (i > 0) {
      const extra = structuredClone(sample), row = extra.sources[i];
      row.state.counts.network_requests = 800;
      syncState(row);
      run(extra);
      row.state.counts.network_requests++;
      syncState(row);
      assert.throws(() => run(extra), /Browser request budget/);
    }
    // Keep the event, file log, records and SQLite copies consistent. A
    // record may share a millisecond with dispatch but cannot predate it.
    const copy = structuredClone(sample);
    const s = copy.sources[i];
    const point = copy.trace.find(t => t[0] === source.events[0].data.source_id && t[3] !== null);
    const record = s.events[3].data;
    record.collected_at = new Date(point[3]).toISOString();
    s.log[3] = s.events[3];
    s.rows[0] = record;
    s.sqlite.events[3].json = JSON.stringify(s.events[3]);
    s.sqlite.records[0].json = JSON.stringify(record);
    run(copy);
    point[3]++;
    assert.throws(() => run(copy), /before dispatch/);
    const times = sample.trace.filter(t => t[0] === source.events[0].data.source_id).map(t => t[2]);
    const late = structuredClone(sample);
    setElapsed(late.sources[i], times[17] + 2);
    assert.throws(() => run(late), /terminal trace/);
    const early = structuredClone(sample);
    setElapsed(early.sources[i], times[15] - times[1] - 1);
    assert.throws(() => run(early));
  }
  for (const change of [
    r => r.sources = indexed(r.sources),
    r => r.requests = indexed(r.requests),
    r => r.sources[1].rows = indexed(r.sources[1].rows),
    ...['events', 'records', 'jobs'].map(table => r => {
      const { sqlite } = r.sources[2];
      sqlite[table] = indexed(sqlite[table]);
    }),
    r => r.sources[0].sqlite.events[0].json += '\n',
    r => r.sources[1].sqlite.records[0].json += ' ',
    r => r.sources[2].sqlite.jobs[0].result += '\r',
    r => r.trace.pop(),
    r => r.requests.reverse(),
    r => r.requests[1] = r.requests[0],
    r => r.requests[1][0] = 'POST',
    r => r.requests.forEach((hit, i) => hit[2] = i + 1),
    r => r.requests.at(-1)[2] += 500000000,
    r => r.trace.forEach(t => t[2] = 0),
    r => setElapsed(r.sources[0], 0),
    r => {
      const point = r.trace.find(t => t[3]);
      const source = r.sources.find(s => s.events[0].data.source_id === point[0]);
      point[3] = Date.parse(source.events[1].timestamp) - 1;
    },
    r => r.trace.filter(t => t[3])[1][3] = r.trace.filter(t => t[3])[0][3] + 49,
    r => r.sources[0].log[2].data.request_id = '0'.repeat(64),
    r => r.sources[1].sqlite.jobs[2].reported = 0,
    r => r.sources[2].sqlite.events[5].seq = 4,
    r => r.sources[2].sqlite.records[2].content_hash = '0'.repeat(64),
    r => r.sources[1].state.output.records = 'baseline.jsonl',
    r => r.sources[0].rows[1].payload.title = 'wrong',
    r => {
      const s = r.sources[1], record = s.events[3].data;
      record.collected_at = new Date(Date.parse(s.events[1].timestamp) - 1).toISOString();
      s.rows[0] = record;
      s.sqlite.records[0].json = JSON.stringify(record);
      s.log[3] = s.events[3];
      s.sqlite.events[3].json = JSON.stringify(s.events[3]);
    },
    r => {
      const s = r.sources[2];
      s.state.finished_at = new Date(Date.parse(s.events[17].timestamp) + 1).toISOString();
      s.events[17].data = s.state;
      s.log[17] = s.events[17];
      s.sqlite.events[17].json = JSON.stringify(s.events[17]);
    },
    r => r.sources[2].sqlite.integrity[0].integrity_check = 'bad',
    r => r.sources[1].events.splice(8, 4),
    r => r.base = 'http://127.0.0.2:4444',
    r => r.sources[1] = r.sources[2],
    r => {
      const s = r.sources[0];
      s.events[0].data.config_hash = '0'.repeat(64);
      s.log[0] = s.events[0];
      s.sqlite.events[0].json = JSON.stringify(s.events[0]);
    },
    r => {
      const s = r.sources[1];
      s.events[2].data.browser_version = '1.0.0';
      s.log[2] = s.events[2];
      s.sqlite.events[2].json = JSON.stringify(s.events[2]);
    },
  ]) {
    const value = structuredClone(sample);
    change(value);
    assert.throws(() => run(value));
  }
  assert.throws(() => replayRound(sample, round, 0, { ...start, smoke: false }, new Set()));
  const ids = new Set();
  replayRound(sample, round, 0, start, ids);
  assert.throws(() => replayRound(sample, round, 0, start, ids));
});
