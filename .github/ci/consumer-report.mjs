// Share the receipt checks that do not need a packed build with the
// offline notice reviewer. Only CI can compare the actual tarball bytes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { checkCount, checkNames } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };

const projection = ['status', 'consumerDependencies', 'consumerNotices'];

export function checkInstallation(report, filename, browser) {
  const keys = [...projection, 'package', 'sha256', 'inspectedRuns', 'files', 'buildFiles', 'assets', 'checks'];
  if (browser) keys.push('browserProbes');
  assert.deepEqual(Object.keys(report).sort(), keys.sort(), 'Unexpected consumer report fields');
  assert.equal(report.status, 'PASS');
  assert.equal(report.package, filename);
  assert.match(report.sha256, /^[a-f0-9]{64}$/);
  const names = browser ? [...policy.consumer, ...policy.browserConsumer] : policy.consumer;
  const { checks } = checkNames(report.checks, names);
  const label = browser ? 'browser consumer' : 'consumer';
  assert.equal(checks, names.length, 'Unexpected ' + label + ' checks');
  assert.equal(report.inspectedRuns, browser ? 22 : 18, 'Reinstalled ' + label + ' history');
  return { package: filename, sha256: report.sha256, checks, inspectedRuns: report.inspectedRuns };
}

export function checkProbes(probes, lock, chromium = 'chromium-headless') {
  assert.ok(['chromium-headless', 'chromium-full'].includes(chromium));
  const selected = { chromium, camoufox: 'camoufox' };
  assert.deepEqual(Object.keys(probes).sort(), Object.keys(selected).sort(), 'Unexpected browser probes');
  for (const [name, build] of Object.entries(selected)) {
    const pin = lock.builds[build];
    assert.deepEqual(probes[name], { build, version: pin.version, archive: pin.archive_sha256,
      launch: true, guard: true }, 'Missing or inconsistent ' + name + ' probe');
  }
}

// A cross-platform archive can also supply just the dependency projection.
// Never discard a failure or a partial checklist by projecting first.
export function archiveInstallation(bytes, filename) {
  const report = decodeJson(bytes, 'consumer.json', false, checkCount);
  const { status, consumerDependencies, consumerNotices } = report;
  assert.equal(status, 'PASS');
  if (Object.keys(report).length === projection.length) {
    assert.deepEqual(Object.keys(report).sort(), projection.toSorted(), 'Unexpected consumer projection');
  } else {
    const browser = Object.hasOwn(report, 'browserProbes');
    checkInstallation(report, filename, browser);
    for (const n of [report.files, report.assets, report.buildFiles]) assert.ok(Number.isSafeInteger(n) && n > 0);
    assert.equal(report.assets, 5 + policy.schemas);
    assert.ok(report.files > report.assets + report.buildFiles);
    if (browser) {
      const { platform } = consumerNotices;
      assert.ok(['linux-x64', 'linux-arm64', 'win32-x64'].includes(platform));
      const path = platform === 'linux-x64' ? 'browsers.lock.json' : 'browser-locks/' + platform + '.json';
      const lock = decodeJson(readFileSync(new URL('../../' + path, import.meta.url)), path, false);
      assert.equal(lock.platform, platform);
      checkProbes(report.browserProbes, lock, report.browserProbes.chromium.build);
    }
  }
  return { status, consumerDependencies, consumerNotices };
}

if (import.meta.main) process.stdout.write(JSON.stringify(archiveInstallation(readFileSync(0), process.argv[2])));
