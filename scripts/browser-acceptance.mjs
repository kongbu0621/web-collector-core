import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { decodeJson } from './install-browsers.mjs';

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

function checkRun(events) {
  assert.equal(events[0]?.type, 'run_started');
  assert.equal(events.at(-1).type, 'run_finished');
  const id = events[0].run_id, summary = events.at(-1).data;
  assert.ok(id && events.every((e, i) => e.run_id === id && e.seq === i + 1));
  assert.equal(summary.run_id, id);
  assert.equal(summary.seq, events.length);
  const records = events.filter(e => e.type === 'record_committed').map(e => e.data);
  assert.equal(records.length, summary.counts.records);
  assert.ok(records.every(record => record.run_id === id));
  return { id, summary, records };
}

// Check fresh, completed collections using the SDK installed from the tarball.
// Read the two output files before opening the journal through the public API.
export async function checkDelivery(stdout, dataDir, { eventSchema, readRun }) {
  const events = jsonLines(stdout, 'CLI output');
  for (const event of events) eventSchema.parse(event);
  const { id, summary, records } = checkRun(events);
  assert.deepEqual(summary.output, { events: `runs/${id}/events.jsonl`, records: `runs/${id}/records.jsonl` });
  for (const [name, expected] of Object.entries({ events, records })) {
    const file = name + '.jsonl';
    const bytes = await readFile(join(dataDir, 'runs', id, file));
    assert.deepEqual(jsonLines(bytes, file), expected, file + ' differs from CLI output');
  }
  assert.deepEqual(await readRun(id, { data_dir: dataDir }), summary, 'Journal differs from CLI summary');
  return events;
}

// Both the checkout SDK and the installed CLI must identify the browser that
// passed their own probes. Never put a machine-local path into the report.
export function probeEvidence(doctor, manifest, lock, chromium = 'chromium-headless') {
  assert.ok(['chromium-headless', 'chromium-full'].includes(chromium));
  assert.equal(lock.platform, 'linux-x64');
  assert.equal(doctor.platform, 'linux');
  assert.equal(doctor.architecture, 'x64');
  assert.equal(doctor.backends.impit.available, true);
  const probes = {};
  for (const [name, build] of [['chromium', chromium], ['camoufox', 'camoufox']]) {
    const backend = doctor.backends[name], pin = lock.builds[build];
    assert.equal(manifest[name].build, build);
    assert.ok(isAbsolute(manifest[name].directory));
    assert.equal(backend.available, true, backend.reason || name);
    assert.equal(backend.launch_verified, true);
    assert.equal(backend.request_guard_verified, true);
    assert.equal(backend.version, pin.version);
    assert.ok(backend.path === join(manifest[name].directory, pin.executable), 'Wrong ' + name + ' executable');
    probes[name] = { build, version: backend.version, archive: pin.archive_sha256,
      launch: backend.launch_verified, guard: backend.request_guard_verified };
  }
  return probes;
}

// Bind each installed CLI invocation to its own loopback requests and attempt
// results. A successful doctor command alone cannot identify the engine used.
export function checkBrowserRun({ mode, probes, base, hits, events, exitCode }) {
  assert.ok(['browser', 'stealth'].includes(mode));
  const backend = mode === 'browser' ? 'chromium' : 'camoufox';
  assert.ok(probes[backend].version);
  const https = new URL(base).protocol === 'https:';
  const paths = https ? ['/ok', '/redirect?to=/denied'] : ['/dynamic'];
  const data = type => events.filter(e => e.type === type).map(e => e.data);
  assert.equal(exitCode, https ? 3 : 0, 'Unexpected collect exit code');
  // These serial fixtures have no retries, pauses or run warnings. Verify the
  // delivery order before splitting by type so a misplaced result cannot pass.
  const types = ['run_started', 'attempt_started', 'attempt_result', 'record_committed', 'page_result'];
  if (https) types.push('attempt_started', 'attempt_result', 'page_result');
  assert.deepEqual(events.map(e => e.type), [...types, 'run_finished']);
  const { summary, records: [record] } = checkRun(events);
  assert.equal(events[0].data.source_id, 'fixture');
  assert.equal(summary.lifecycle_state, 'completed');
  assert.equal(summary.status, https ? 'partial' : 'success');
  assert.deepEqual(summary.errors, https ? { POLICY_DENIED: 1 } : {});
  const { counts } = summary;
  assert.equal(counts.requested_pages, paths.length);
  assert.equal(counts.unique_pages, paths.length);
  assert.equal(counts.pending_pages, 0);
  assert.equal(counts.attempts, paths.length);
  assert.equal(counts.succeeded_pages, 1);
  assert.equal(counts.failed_pages, paths.length - 1);
  assert.equal(counts.records, 1);
  const starts = data('attempt_started'), attempts = data('attempt_result'), pages = data('page_result');
  for (const [i, path] of paths.entries()) {
    const page = pages[i], attempt = attempts[i];
    assert.equal(page.url, base + path);
    assert.equal(page.request_id, createHash('sha256').update(JSON.stringify(['fixture', 'GET', page.url])).digest('hex'));
    for (const row of [starts[i], attempt, page]) {
      assert.equal(row.request_id, page.request_id);
      assert.equal(row.backend, backend);
      assert.equal(row.attempt_count, 1);
    }
    assert.equal(attempt.browser_version, probes[backend].version);
    assert.equal(attempt.outcome, i === 0 ? 'valid' : 'failed');
    assert.equal(page.page_status, i === 0 ? 'success' : 'failed');
    assert.equal(page.record_count, i === 0 ? 1 : 0);
    for (const row of [attempt, page]) {
      if (i === 0) assert.equal(row.error, null);
      else {
        assert.equal(row.error.code, 'POLICY_DENIED');
        assert.equal(row.error.backend, backend);
        assert.equal(row.error.attempt_count, 1);
      }
    }
  }
  // Ignore unrelated traffic such as robots.txt and the browser's favicon.
  const documents = hits.filter(hit => paths.includes(hit.url));
  assert.deepEqual(documents.map(hit => [hit.method, hit.url]), paths.map(path => ['GET', path]));
  assert.ok(!hits.some(hit => new URL(hit.url, base).pathname === '/denied'), 'Denied target was reached');
  assert.equal(record.source_id, 'fixture');
  assert.equal(record.url, pages[0].url);
  assert.equal(record.payload.title, https ? 'OK' : 'Rendered by JavaScript');
}
