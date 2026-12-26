import assert from 'node:assert/strict';
import { isAbsolute, join } from 'node:path';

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
  assert.equal(events[0].type, 'run_started');
  assert.equal(events.at(-1).type, 'run_finished');
  assert.equal(data('run_started').length, 1);
  assert.equal(data('run_finished').length, 1);
  assert.ok(events[0].run_id && events.every(e => e.run_id === events[0].run_id));
  const { status, counts } = events.at(-1).data;
  assert.equal(status, https ? 'partial' : 'success');
  assert.deepEqual([counts.attempts, counts.succeeded_pages, counts.failed_pages, counts.records],
    [paths.length, 1, paths.length - 1, 1]);
  const starts = data('attempt_started'), attempts = data('attempt_result'), pages = data('page_result');
  for (const rows of [starts, attempts, pages]) assert.equal(rows.length, paths.length);
  assert.equal(new Set(pages.map(p => p.request_id)).size, paths.length);
  for (const [i, path] of paths.entries()) {
    const page = pages[i], attempt = attempts[i];
    assert.equal(page.url, base + path);
    assert.ok(page.request_id);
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
      else assert.equal(row.error.code, 'POLICY_DENIED');
    }
    assert.ok(hits.some(hit => hit.method === 'GET' && hit.url === path), 'Missing fixture GET ' + path);
  }
  assert.ok(!hits.some(hit => new URL(hit.url, base).pathname === '/denied'), 'Denied target was reached');
  const records = data('record_committed');
  assert.equal(records.length, 1);
  assert.equal(records[0].url, pages[0].url);
  assert.equal(records[0].payload.title, https ? 'OK' : 'Rendered by JavaScript');
}
