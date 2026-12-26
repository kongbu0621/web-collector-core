import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { checkRun } from './cli-delivery.mjs';

// Both the checkout SDK and the installed CLI must identify the browser that
// passed their own probes. Never put a machine-local path into the report.
export function probeEvidence(doctor, manifest, lock, chromium = 'chromium-headless', platform = 'linux-x64') {
  assert.ok(['chromium-headless', 'chromium-full'].includes(chromium));
  assert.ok(['linux-x64', 'win32-x64', 'linux-arm64'].includes(platform));
  assert.equal(lock.platform, platform);
  assert.equal(doctor.platform, platform.split('-')[0]);
  assert.equal(doctor.architecture, platform.split('-')[1]);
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

// Each serial run starts with a fresh policy cache. The HTTPS fixture serves
// two loopback hosts on the same port, so a matching path alone is ambiguous.
export function checkFixtureRequests(base, hits, paths) {
  const { host } = new URL(base);
  const expected = ['/robots.txt', ...paths];
  let index = 0;
  for (const hit of hits) {
    assert.equal(hit.method, 'GET', 'Unexpected fixture request method');
    assert.equal(hit.host ?? hit.headers?.host, host, 'Unexpected fixture host');
    if (index > 0 && hit.url === '/favicon.ico') continue;
    assert.ok(index < expected.length && hit.url === expected[index], 'Unexpected fixture request at ' + index);
    index++;
  }
  assert.equal(index, expected.length, 'Missing fixture request');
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
  assert.ok(Number.isSafeInteger(counts.network_requests) && counts.network_requests >= hits.length,
    'Network request count does not cover observed fixture requests');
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
    assert.equal(attempt.not_before, null);
    assert.equal(page.page_status, i === 0 ? 'success' : 'failed');
    assert.equal(page.record_count, i === 0 ? 1 : 0);
    assert.equal(page.validation, i === 0 ? 'valid' : 'not_run');
    // A denied redirect may be stopped before its response reaches Playwright.
    if (i === 0 || page.http_status !== null) {
      assert.equal(page.http_status, i === 0 ? 200 : 302);
      assert.equal(page.final_url, page.url);
    } else assert.equal(page.final_url, null);
    for (const row of [attempt, page]) {
      if (i === 0) assert.equal(row.error, null);
      else {
        assert.equal(row.error.code, 'POLICY_DENIED');
        assert.equal(row.error.stage, 'robots');
        assert.equal(row.error.retryable, false);
        assert.equal(row.error.retry_after_ms, null);
        assert.equal(row.error.backend, backend);
        assert.equal(row.error.attempt_count, 1);
      }
    }
  }
  checkFixtureRequests(base, hits, paths);
  assert.equal(record.source_id, 'fixture');
  assert.equal(record.url, pages[0].url);
  assert.equal(record.payload.title, https ? 'OK' : 'Rendered by JavaScript');
}
