import { installation } from './consumer-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { consumerReport, verifyTree } from '../../scripts/dependency-inventory.mjs';
import { createHash } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { accepts, browserOutcomes, browserStep, checkArchitecture, checkBrowserConsumer, checkConsumer, checkPack, checkResolution, evaluate, verify } from './report.mjs';
import { checkBrowsers } from './browsers.mjs';
import { checkDelivery, pauseAfterRecord } from '../../scripts/cli-delivery.mjs';
import { checkBrowserRun, checkFixtureRequests, probeEvidence } from '../../scripts/browser-acceptance.mjs';
import { checkCore, checkFiles, totals, withEvidenceFiles } from './evidence.mjs';
import { buildDigest, buildFiles, coreFiles, partition, runFiles, sha, shards, testsDigest } from './core.mjs';
import policy from './pr21.json' with { type: 'json' };

const success = () => Object.fromEntries(
  evaluate({}, {}).checks.map(({ id }) => [id, { outcome: 'success' }])
);
const validators = Object.fromEntries(Object.keys(verify('unused')).map(key => [key, () => {}]));

test('missing validators and dropped evidence never turn into a green CI', () => {
  const result = evaluate(success(), {});
  assert.equal(result.ci, 'FAIL');
  for (const name of Object.keys(validators)) {
    const partial = { ...validators };
    delete partial[name];
    const result = evaluate(success(), partial);
    assert.equal(result.checks.find(c => c.id === name).status, 'FAIL');
  }
});

test('CI success never grants release without external validation', () => {
  const result = evaluate(success(), validators);
  assert.equal(result.ci, 'PASS');
  assert.equal(result.release, 'BLOCKED');
  assert.equal(accepts(result, false), false, 'An aggregate without workflow identity cannot authorize acceptance');
  assert.ok(!accepts(result, true));
  assert.equal(result.releaseChecks.find(c => c.id.startsWith('A07')).status, 'BLOCKED');
});
test('failure takes priority over cancellation, skipped and missing steps', () => {
  const steps = success();
  delete steps.node;
  steps.schemas.outcome = 'skipped';
  steps.core.outcome = 'cancelled';
  const incomplete = evaluate(steps, validators);
  const state = id => incomplete.checks.find(c => c.id === id).status;
  assert.equal(state('node'), 'NOT_RUN');
  assert.equal(state('schemas'), 'NOT_RUN');
  assert.equal(state('core'), 'BLOCKED');
  assert.equal(incomplete.ci, 'BLOCKED');
  assert.ok(!accepts(incomplete, false));
  const drift = success();
  drift.inputs.outcome = 'failure';
  assert.equal(evaluate(drift, validators).ci, 'FAIL');
  delete drift.inputs;
  assert.equal(evaluate(drift, validators).ci, 'BLOCKED');
  steps.consumer.outcome = 'failure';
  assert.equal(evaluate(steps, validators).ci, 'FAIL');
});
test('successful commands with invalid evidence cannot pass', () => {
  const result = evaluate(success(), { ...validators, architecture() { throw new Error('missing RF4'); } });
  assert.equal(result.ci, 'FAIL');
  assert.equal(result.release, 'FAIL');
  assert.equal(result.checks.find(c => c.id === 'architecture').reason, 'Invalid architecture evidence');
});

test('Validator exceptions produce fixed failure reasons even for non-Error values', () => {
  for (const error of [new Error('private-test-input'), null, { get message() { throw Error('unexpected access'); } }]) {
    const throwing = Object.fromEntries(Object.keys(validators).map(id => [id, () => { throw error; }]));
    const result = evaluate(success(), throwing);
    assert.equal(result.ci, 'FAIL');
    assert.ok(!JSON.stringify(result).includes('private-test-input'));
    for (const id of Object.keys(throwing)) {
      const row = result.checks.find(c => c.id === id);
      assert.equal(row.status, 'FAIL');
      assert.ok(row.reason && row.reason.length <= 300);
    }
  }
});
function fixtureTap(n, names = []) {
  const details = "\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...";
  return ['TAP version 13', ...Array.from({ length: n }, (_, i) => 'ok ' + (i + 1) + ' - ' + (names[i] ?? 'sample') + details),
    '1..' + n, '# tests ' + n, '# suites 0', '# pass ' + n, '# fail 0', '# cancelled 0',
    '# skipped 0', '# todo 0', '# duration_ms 1.5', ''].join('\n');
}
function browserRecords(files) {
  const names = Object.values(files).flat();
  const tap = fixtureTap(names.length, names), entries = [];
  totals(tap, entries);
  const cases = Object.entries(files).map(([file, { length: tests }]) => JSON.stringify({
    file, success: true, resultsSha256: sha(JSON.stringify(entries.splice(0, tests))),
    counts: { tests, passed: tests, topLevel: tests, suites: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
  })).join('\n');
  return { tap, cases };
}

test('browser evidence requires both pinned launches and the current test run', () => {
  const lock = JSON.parse(readFileSync('browsers.lock.json'));
  const doctor = { platform: 'linux', architecture: 'x64', backends: { impit: { available: true } } };
  const manifest = {};
  for (const [name, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    const directory = join(tmpdir(), name);
    manifest[name] = { build, directory };
    doctor.backends[name] = { available: true, launch_verified: true, request_guard_verified: true,
      path: join(directory, lock.builds[build].executable), version: lock.builds[build].version };
  }
  const probes = probeEvidence(doctor, manifest, lock);
  for (const name of ['chromium', 'camoufox']) {
    assert.ok(!('path' in probes[name]));
    for (const field of ['available', 'request_guard_verified', 'launch_verified', 'version', 'path']) {
      const changed = structuredClone(doctor);
      changed.backends[name][field] = false;
      assert.throws(() => probeEvidence(changed, manifest, lock));
    }
  }
  const expected = { head: 'a'.repeat(40), run: '42', platform: 'linux-x64', node: process.version,
    build: sha('dist'), lock: sha('lock'), testsSha256: sha('tests'), files: Object.keys(policy.browserFiles) };
  const check = (files, change = () => {}) => {
    const { tap, cases } = browserRecords(files);
    const report = structuredClone({ inputs: expected, attempt: '1', probes, hashes: { tap: sha(tap), cases: sha(cases) },
      consumer: {} });
    change(report);
    return checkBrowsers(report, expected, '2', cases, tap);
  };
  const baseline = policy.browserFiles;
  assert.equal(expected.files.length, 16);
  assert.equal(Object.values(baseline).flat().length, policy.browserTests);
  assert.equal(check(baseline).pass, 109);
  assert.throws(() => check(baseline, r => r.failure = true), /browser report fields/);
  const evidence = 'tests/browser/evidence.test.mjs';
  for (const mode of ['browser', 'stealth']) {
    assert.ok(baseline[evidence].includes(mode + ' rejects invalid session capture and reopens the last good snapshot'));
    assert.ok(baseline[evidence].includes(mode + ' preserves distinct cookie scopes and rejects a conflicting snapshot'));
  }
  assert.ok(baseline[evidence].includes('Chromium refuses a cookie path that would widen on session restore'));
  for (const name of baseline[evidence]) {
    const replaced = baseline[evidence].map(entry => entry === name ? 'unrelated passing case' : entry);
    assert.throws(() => check({ ...baseline, [evidence]: replaced }), /evidence\.test/);
  }
  const https = 'tests/browser/https-policy.test.mjs', integration = 'tests/browser/integration.test.mjs';
  const cases = baseline[https];
  assert.equal(cases.length, 29);
  assert.equal(check({ ...baseline, [https]: ['additional case', ...cases.toReversed()] }).pass, 110);
  assert.throws(() => check({ ...baseline, [https]: cases.slice(1) }), /https-policy/);
  assert.throws(() => check({ ...baseline, [https]: cases.slice(1),
    [integration]: [...baseline[integration], cases[0]] }), /https-policy/);
  // All of these have consistent TAP, file totals and digests. The count
  // alone cannot tell if both modes actually ran the expected cases.
  for (const replacement of [
    ['another case', ...cases.slice(1)],
    [...cases, cases[0]],
    cases.map(name => name.replace(/^stealth:/, 'browser:')),
  ]) assert.throws(() => check({ ...baseline, [https]: replacement }), /https-policy/);
  assert.throws(() => check({ ...baseline, [https]: [baseline[integration][0], ...cases.slice(1)],
    [integration]: [cases[0], ...baseline[integration].slice(1)] }), /https-policy/);
  for (const key of Object.keys(expected)) assert.throws(() => check(baseline, r => { delete r.inputs[key]; }));
  for (const corrupt of [r => delete r.probes.chromium, r => r.probes.camoufox.guard = false,
    r => r.probes.chromium.build = 'chromium-full', r => r.probes.camoufox.version = 'wrong',
    r => r.probes.extra = {}, r => r.attempt = '3', r => r.hashes.cases = '', r => r.hashes.tap = '']) {
    assert.throws(() => check(baseline, corrupt));
  }
});

test('browser package checks require the same tarball and both HTTPS policies', () => {
  const bytes = Buffer.from('current archive');
  // Keep this layout check independent of the actual package build.
  const built = ['dist/cli/index.js', 'dist/index.js', 'dist/index.d.ts'];
  const assets = ['scripts/install-browsers.mjs', 'examples/python-consumer.py',
    'browsers.lock.json', 'browser-locks/win32-x64.json', 'browser-locks/linux-arm64.json', ...readdirSync('schemas').map(f => 'schemas/' + f)];
  const files = ['package.json', ...built, ...assets].map(path => ({ path }));
  const pkg = { files, entryCount: files.length, filename: 'current.tgz' };
  const probes = { chromium: { version: 'locked' }, camoufox: { version: 'locked' } };
  const report = { package: pkg.filename, sha256: sha(bytes), status: 'PASS', browserProbes: probes,
    files: files.length, buildFiles: built.length, assets: assets.length,
    checks: [...policy.consumer, ...policy.browserConsumer], inspectedRuns: 22,
    consumerDependencies: installation('linux-x64'), consumerNotices: {} };
  const check = r => checkBrowserConsumer(r, bytes, { probes, pkg, built });
  for (const inspectedRuns of [undefined, 0, 1, 18, 21, 23, '22', true])
    assert.throws(() => check({ ...report, inspectedRuns }), /Reinstalled/);
  assert.equal(check(report).checks, 52);
  for (const change of [{ failure: true }, { review: { status: 'FAIL' } }])
    assert.throws(() => check({ ...report, ...change }), /consumer report fields/);
  const arm = { ...report, consumerDependencies: installation('linux-arm64') };
  assert.throws(() => check(arm), /optional platform packages/);
  assert.equal(checkBrowserConsumer(arm, bytes, { probes, pkg, built, platform: 'linux-arm64' }).review.status, 'PASS');

  assert.throws(() => check({ ...report, checks: [...report.checks, 'extra'] }), /Unexpected browser consumer/);
  assert.throws(() => checkConsumer(report, pkg.filename, bytes), /browser/i);
  assert.throws(() => check({ ...report, sha256: sha('previous archive') }));
  assert.throws(() => check({ ...report, checks: policy.consumer }));
  for (const field of ['files', 'buildFiles', 'assets']) {
    for (const value of [undefined, 0, report[field] + 1, String(report[field])])
      assert.throws(() => check({ ...report, [field]: value }));
  }
  assert.throws(() => check({ ...report, browserProbes: undefined }));
  assert.throws(() => check({ ...report, browserProbes: { ...probes, camoufox: { version: 'stale' } } }));
  for (const name of report.checks) {
    assert.throws(() => check({ ...report, checks: report.checks.map(item => item === name ? 'other' : item) }));
  }
});

test('browser evidence independently verifies the packed build when ordinary installation did not finish', t => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'browsers'));
  const put = (file, data) => writeFileSync(join(dir, file), data);
  const npm = process.env.npm_execpath;
  const args = ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', dir];
  const pack = JSON.parse(execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args));
  const [pkg] = pack;
  const tar = readFileSync(join(dir, pkg.filename));
  const lock = readFileSync('browsers.lock.json');
  const { builds } = JSON.parse(lock);
  const probes = {};
  for (const [name, build] of [['chromium', 'chromium-headless'], ['camoufox', 'camoufox']]) {
    probes[name] = { build, version: builds[build].version, archive: builds[build].archive_sha256,
      launch: true, guard: true };
  }
  const files = Object.keys(policy.browserFiles).sort();
  const { tap, cases } = browserRecords(Object.fromEntries(files.map(f => [f, policy.browserFiles[f]])));
  put('browsers/results.tap', tap);
  put('browsers/cases.ndjson', cases);
  const consumerDependencies = installation('linux-x64');
  const packages = JSON.parse(readFileSync('docs/evidence/v01-npm-notices.json')).packages;
  Object.assign(packages, JSON.parse(readFileSync('docs/evidence/v01-consumer-notices.json')).packages);
  for (const key of [...consumerDependencies.omitted, ...consumerDependencies.sourceOnly]) delete packages[key];
  const inputs = { head: 'a'.repeat(40), run: '42', platform: 'linux-x64', node: process.version,
    build: buildDigest(), testsSha256: testsDigest(), lock: sha(lock), files };
  const consumer = { status: 'PASS', package: pkg.filename, sha256: sha(tar), browserProbes: probes,
    files: pkg.entryCount, buildFiles: buildFiles().length, assets: 5 + readdirSync('schemas').length,
    checks: [...policy.consumer, ...policy.browserConsumer], inspectedRuns: 22,
    consumerDependencies, consumerNotices: { platform: 'linux-x64', packages } };
  const { browsers } = verify(dir, inputs.head, inputs.run, '2');
  const check = (transform = text => text) => {
    const data = transform(JSON.stringify({ inputs, attempt: '1', probes, hashes: { tap: sha(tap), cases: sha(cases) }, consumer }));
    put('browsers/browsers.json', data);
    return browsers({ sha256: sha(data) });
  };
  put('pack.json', JSON.stringify(pack));
  assert.equal(check().consumer.sha256, sha(tar));
  assert.throws(() => check(text => text.replace('"inspectedRuns":22', '"inspectedRuns":22.0')), /integer/);
  for (const [change, reason] of [
    [p => p.name = 'other', /checkout and build/], [p => p.files[0].mode++, /checkout and build/],
    [p => p.size++, /size mismatch/], [p => p.integrity += 'x', /integrity mismatch/],
  ]) {
    const copy = structuredClone(pack);
    change(copy[0]);
    put('pack.json', JSON.stringify(copy));
    assert.throws(check, reason);
  }
  put('pack.json', JSON.stringify(pack).replace('"size":' + pkg.size, '"size":' + pkg.size + '.0'));
  assert.throws(check, /integer/);
  put('pack.json', JSON.stringify(pack));
  // Even a matching consumer report cannot authorize different bytes of the same size.
  tar[0] ^= 1;
  put(pkg.filename, tar);
  consumer.sha256 = sha(tar);
  assert.throws(check, /integrity mismatch/);
  pkg.integrity = 'sha512-' + createHash('sha512').update(tar).digest('base64');
  pkg.shasum = createHash('sha1').update(tar).digest('hex');
  put('pack.json', JSON.stringify(pack));
  assert.throws(check, /checkout and build/);
});

function writeJournal(dir, events) {
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try {
    db.exec('DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS records;' +
      'CREATE TABLE events(seq INTEGER PRIMARY KEY, json TEXT);' +
      'CREATE TABLE records(id INTEGER PRIMARY KEY, json TEXT, acknowledged INTEGER);');
    for (const event of events) {
      db.prepare('INSERT INTO events VALUES (?,?)').run(event.seq, JSON.stringify(event));
      if (event.type === 'record_committed')
        db.prepare('INSERT INTO records(json, acknowledged) VALUES (?,1)').run(JSON.stringify(event.data));
    }
  } finally { db.close(); }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(events.at(-1).data));
}

test('installed CLI delivery matches both JSONL logs and the journal summary', async t => {
  const data = mkdtempSync(join(tmpdir(), 'report-delivery-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const id = 'run', dir = join(data, 'runs', id);
  mkdirSync(dir, { recursive: true });
  const record = { run_id: id, payload: { title: '测试 Café' }, content_hash: 'same' };
  const summary = { run_id: id, seq: 3, counts: { records: 1 },
    output: { events: 'runs/run/events.jsonl', records: 'runs/run/records.jsonl' } };
  const events = ['run_started', 'record_committed', 'run_finished'].map((type, i) =>
    ({ type, run_id: id, seq: i + 1, data: [{}, record, summary][i] }));
  const lines = rows => Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''));
  const stdout = lines(events), records = lines([record]);
  writeJournal(dir, events);
  const run = (out = stdout, log = stdout, saved = records, journal = summary) => {
    writeFileSync(join(dir, 'events.jsonl'), log);
    writeFileSync(join(dir, 'records.jsonl'), saved);
    return checkDelivery(out, data, {
      eventSchema: { parse: event => assert.ok(events.some(e => e.type === event.type)) },
      readRun: async (key, options) => {
        assert.equal(key, id);
        assert.deepEqual(options, { data_dir: data });
        return journal;
      },
    });
  };
  assert.deepEqual(await run(), events);
  const altered = lines([{ ...record, payload: { title: 'edited' } }]);
  await assert.rejects(run(stdout, stdout, altered), /records.jsonl/);
  await assert.rejects(run(stdout, stdout, Buffer.concat([records, records])), /records.jsonl/);
  await assert.rejects(run(stdout, lines(events.slice(1))), /events.jsonl/);
  await assert.rejects(run(stdout, stdout, records, { ...summary, seq: 2 }), /Journal/);
  await assert.rejects(run(stdout.subarray(0, -1)), /Truncated/);
  await assert.rejects(run(Buffer.from(stdout.toString().replace('"seq":1', '"seq":2,"seq":1'))), /Duplicate/);
  const invalid = Buffer.from(stdout);
  invalid[invalid.indexOf('Café')] = 0xff;
  await assert.rejects(run(invalid), /utf-8/i);
  const edited = structuredClone(events);
  edited[1].data.payload.title = 'edited';
  await assert.rejects(run(lines(edited), lines(edited), altered), /SQLite event/);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...summary, seq: 7 }));
  await assert.rejects(run(), /state.json/);
  writeJournal(dir, events);
  const db = new DatabaseSync(join(dir, 'run.sqlite'));
  try { db.exec('UPDATE records SET acknowledged=0'); } finally { db.close(); }
  await assert.rejects(run(), /SQLite record/);
});

test('installed CLI pause requires SIGINT and an uninterrupted resume sequence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'report-pause-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'runs', 'run');
  mkdirSync(dir, { recursive: true });
  const record = { run_id: 'run', title: '测试' };
  const summary = { run_id: 'run', counts: { records: 1 },
    output: { events: 'runs/run/events.jsonl', records: 'runs/run/records.jsonl' } };
  const events = [
    ['run_started', { config_hash: 'cfg' }], ['record_committed', record],
    ['run_paused', { ...summary, seq: 3 }], ['run_resumed', { previous_state: 'paused', config_hash: 'cfg' }],
    ['run_finished', { ...summary, seq: 5 }],
  ].map(([type, data], i) => ({ type, run_id: 'run', data, seq: i + 1 }));
  const lines = rows => Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''));
  const prefix = lines(events.slice(0, 3));
  const signals = [];
  const pause = (bytes, code, sent = true) => {
    const child = { stdout: new EventEmitter(), kill(signal) { signals.push(signal); return sent; } };
    const task = Promise.resolve().then(() => {
      for (const byte of bytes) child.stdout.emit('data', Buffer.of(byte));
      if (code) throw Object.assign(new Error('child exit ' + code), { code, stdout: bytes });
    });
    return pauseAfterRecord(Object.assign(task, { child }));
  };
  assert.deepEqual(await pause(prefix, 5), prefix);
  assert.deepEqual(signals, ['SIGINT']);
  await assert.rejects(pause(lines([events[2]]), 5), /child exit/);
  await assert.rejects(pause(prefix, 5, false), /child exit/);
  await assert.rejects(pause(prefix, 0), /Expected a pause/);
  await assert.rejects(pause(Buffer.from('garbage\n'), 5), SyntaxError);
  assert.equal(signals.at(-1), 'SIGKILL');
  writeFileSync(join(dir, 'records.jsonl'), lines([record]));
  const verifyOutput = (rows, options, bytes = lines(rows)) => {
    writeFileSync(join(dir, 'events.jsonl'), bytes);
    return checkDelivery(bytes, root, { eventSchema: { parse: () => {} }, readRun: async () => rows.at(-1).data }, options);
  };
  writeJournal(dir, events.slice(0, 3));
  await verifyOutput(events.slice(0, 3), { paused: true });
  await assert.rejects(verifyOutput(events.slice(0, 3), { paused: true }, Buffer.concat([prefix, Buffer.from('partial')])), /Truncated/);
  writeJournal(dir, events);
  await verifyOutput(events, { resumeAfter: 3 });
  await assert.rejects(verifyOutput(events, { resumeAfter: 2 }));
  for (const change of [
    e => e[3].seq = 800, e => e[3].run_id = 'other', e => e[3].data.config_hash = 'other',
    e => e[3].type = 'warning', e => e[3].data.previous_state = 'running', e => e[4].type = 'warning',
  ]) {
    const changed = structuredClone(events);
    change(changed);
    await assert.rejects(verifyOutput(changed, { resumeAfter: 3 }));
  }
});

test('interrupted CLI output must match the journal across the forced exit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'report-crash-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'runs', 'run');
  mkdirSync(dir, { recursive: true });
  const record = { run_id: 'run', title: '测试 Café' };
  const events = [
    ['run_started', { config_hash: 'cfg' }], ['record_committed', record],
    ['attempt_started', { attempt_count: 1 }],
    ['run_resumed', { previous_state: 'running', config_hash: 'cfg' }],
    ['run_finished', { run_id: 'run', counts: { records: 1 }, seq: 5,
      output: { events: 'runs/run/events.jsonl', records: 'runs/run/records.jsonl' } }],
  ].map(([type, data], i) => ({ type, run_id: 'run', data, seq: i + 1 }));
  const lines = rows => Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''));
  const sdk = { eventSchema: { parse: () => {} }, readRun: async () => events.at(-1).data };
  const options = { resumeAfter: 3, interrupted: true };
  const check = (stdout = lines(events), opts = options) => checkDelivery(stdout, root, sdk, opts);
  writeJournal(dir, events);
  writeFileSync(join(dir, 'records.jsonl'), lines([record]));
  writeFileSync(join(dir, 'events.jsonl'), lines(events));
  await check();
  for (const opts of [{}, { resumeAfter: 3 }, { ...options, resumeAfter: 2 }, { interrupted: true }])
    await assert.rejects(check(undefined, opts));
  await assert.rejects(check(Buffer.concat([lines(events.slice(0, 3)).subarray(0, -1), lines(events.slice(3))])));
  const altered = structuredClone(events);
  altered[1].data.title = 'edited';
  await assert.rejects(check(lines(altered)), /events.jsonl/);
  writeJournal(dir, altered);
  await assert.rejects(check(), /SQLite event 2/);
  for (const change of [
    e => e[2].type = 'run_paused', e => e[2].type = 'page_result',
    e => e[3].data.previous_state = 'paused', e => e[3].data.config_hash = 'different',
  ]) {
    const changed = structuredClone(events);
    change(changed);
    writeJournal(dir, changed);
    writeFileSync(join(dir, 'events.jsonl'), lines(changed));
    await assert.rejects(check(lines(changed)));
  }
});

test('HTTPS policy evidence includes each distinct redirect on the tested host', () => {
  const host = '127.0.0.1:9000', base = 'https://' + host;
  const paths = [301, 302, 303, 307, 308].map(status => '/redirect?to=%2Fdenied&status=' + status);
  const hits = ['/robots.txt', ...paths].map(url => ({ method: 'GET', host, url }));
  const check = rows => checkFixtureRequests(base, rows, paths);
  check(hits);
  for (const [i, hit] of hits.entries()) {
    assert.throws(() => check(hits.toSpliced(i, 1)));
    assert.throws(() => check(hits.with(i, hits[(i + 1) % hits.length])));
    assert.throws(() => check(hits.with(i, { ...hit, host: '127.0.0.2:9000' })));
  }
  assert.throws(() => check([...hits, { ...hits[0], url: '/denied?extra' }]));
  assert.throws(() => check([...hits, { ...hits[0], url: '/redirect?to=/other' }]));
});

test('browser fixtures only allow same-host icon reads after the policy request', () => {
  for (const protocol of ['http:', 'https:']) {
    const host = '127.0.0.1:9000', base = protocol + '//' + host;
    const row = (url, method = 'GET', target = host) => ({ method, url,
      ...(protocol === 'http:' ? { headers: { host: target } } : { host: target }) });
    const hits = [row('/robots.txt'), row('/ok')];
    const check = items => checkFixtureRequests(base, items, ['/ok']);
    check([...hits, row('/favicon.ico')]);
    assert.throws(() => check([row('/favicon.ico'), ...hits]));
    for (const extra of [row('/'), row('/denied/subpath'), row('/write', 'POST'), row('/favicon.ico', 'POST'),
      row('/favicon.ico', 'GET', '127.0.0.2:9000'), row('/favicon.ico', 'GET', '127.0.0.1:9001')]) {
      assert.throws(() => check([...hits, extra]));
    }
  }
});

test('installed browser runs require matching engines, CLI exits and observed fixture requests', () => {
  const probes = { chromium: { version: '151' }, camoufox: { version: '152' } };
  for (const [mode, backend] of [['browser', 'chromium'], ['stealth', 'camoufox']]) {
    for (const https of [false, true]) {
      const base = (https ? 'https' : 'http') + '://127.0.0.1:9000';
      const paths = https ? ['/ok', '/redirect?to=/denied'] : ['/dynamic'];
      const host = new URL(base).host;
      const hits = ['/robots.txt', ...paths].map(url => ({ url, method: 'GET',
        ...(https ? { host } : { headers: { host } }) }));
      const events = [];
      const emit = (type, data) => events.push({ type, data, seq: events.length + 1, run_id: 'run' });
      emit('run_started', { source_id: 'fixture' });
      for (const [i, path] of paths.entries()) {
        const id = { request_id: sha(JSON.stringify(['fixture', 'GET', base + path])), backend, attempt_count: 1 };
        const error = i ? { code: 'POLICY_DENIED', stage: 'robots', backend, attempt_count: 1,
          retryable: false, retry_after_ms: null } : null;
        emit('attempt_started', id);
        emit('attempt_result', { ...id, error, not_before: null, browser_version: probes[backend].version, outcome: i ? 'failed' : 'valid' });
        if (!i) emit('record_committed', { run_id: 'run', source_id: 'fixture', url: base + path,
          payload: { title: https ? 'OK' : 'Rendered by JavaScript' } });
        emit('page_result', { ...id, error: structuredClone(error), url: base + path, final_url: base + path,
          http_status: i ? 302 : 200, validation: i ? 'not_run' : 'valid',
          page_status: i ? 'failed' : 'success', record_count: i ? 0 : 1 });
      }
      emit('run_finished', { run_id: 'run', seq: events.length + 1, lifecycle_state: 'completed',
        errors: https ? { POLICY_DENIED: 1 } : {}, status: https ? 'partial' : 'success', counts: {
        requested_pages: paths.length, unique_pages: paths.length, pending_pages: 0,
        attempts: paths.length, network_requests: hits.length, records: 1, succeeded_pages: 1, failed_pages: paths.length - 1,
      } });
      const run = { mode, probes, events, hits, base, exitCode: https ? 3 : 0 };
      checkBrowserRun(run);
      const withIcon = structuredClone(run);
      withIcon.hits.splice(1, 0, { ...hits[0], url: '/favicon.ico' });
      withIcon.events.at(-1).data.counts.network_requests++;
      checkBrowserRun(withIcon);
      withIcon.events.at(-1).data.counts.network_requests--;
      assert.throws(() => checkBrowserRun(withIcon));
      if (https) {
        // Either the redirect response or the denial can reach the browser callback first.
        const earlyDenial = structuredClone(run);
        Object.assign(earlyDenial.events[7].data, { http_status: null, final_url: null });
        checkBrowserRun(earlyDenial);
      }
      const otherHost = hit => { (https ? hit : hit.headers).host = '127.0.0.2:9000'; };
      for (const change of [
        r => r.mode = mode === 'browser' ? 'stealth' : 'browser',
        r => r.exitCode = https ? 0 : 3,
        r => r.events[2].data.browser_version = 'other',
        r => r.events[2].data.not_before = '2026-12-20T00:00:00Z',
        r => r.events[4].data.http_status = 201,
        r => r.events[4].data.final_url = base + '/other',
        r => r.events[4].data.validation = 'not_run',
        r => r.events.at(-1).data.counts.network_requests--,
        r => r.hits.shift(),
        r => r.hits.push(r.hits.shift()),
        r => r.hits[0].method = 'HEAD',
        r => otherHost(r.hits[0]),
        r => otherHost(r.hits.at(-1)),
        ...(https ? [
          r => { for (const i of [6, 7]) r.events[i].data.error.stage = 'browser_guard'; },
          r => r.events[6].data.error.stage = 'scope',
          r => r.events[7].data.error.retryable = true,
          r => r.events[7].data.error.retry_after_ms = 1000,
          r => r.events[7].data.validation = 'valid',
          r => r.events[7].data.http_status = 200,
          r => r.events[7].data.final_url = base + '/ok',
          r => r.events[7].data.final_url = null,
        ] : []),
        r => r.events[4].data.backend = 'impit',
        r => r.events[4].data.request_id = 'other',
        r => r.events.at(-1).run_id = 'old',
        r => r.events[3].data.run_id = 'old',
        r => r.events[3].data.source_id = 'old',
        r => r.events.at(-1).data.run_id = 'old',
        r => r.events.at(-1).data.lifecycle_state = 'cancelled',
        r => r.events.at(-1).data.counts.pending_pages++,
        r => r.events.at(-1).data.errors.STORAGE_ERROR = 1,
        r => r.events[2].seq++,
        r => r.events.at(-1).data.seq--,
        r => { for (const e of r.events) if (e.data.request_id) e.data.request_id = 'wrong-' + e.data.request_id; },
        r => { [r.events[1], r.events[2]] = [r.events[2], r.events[1]]; r.events.forEach((e, i) => e.seq = i + 1); },
        r => r.events.splice(3, 0, { type: 'run_paused', run_id: 'run', data: {} }),
        r => r.events.at(-1).data.counts.records++,
        r => r.events.splice(3, 0, r.events[3]),
        r => r.hits.at(-1).method = 'POST',
        r => r.hits.pop(),
        r => r.hits.push({ ...r.hits.at(-1) }),
        r => r.hits.push({ method: 'GET', url: '/denied?query' }),
      ]) {
        const changed = structuredClone(run);
        change(changed);
        assert.throws(() => checkBrowserRun(changed), String(change));
      }
    }
  }
});

test('browser job and download failures cannot be promoted by old evidence', () => {
  const run = (download, producer, hash = 'expected') => {
    const steps = success();
    steps.browsers = browserStep({ outcome: download }, producer, hash);
    const result = evaluate(steps, { ...validators, browsers: o => assert.equal(o.sha256, 'expected') });
    return [result.ci, result.releaseChecks.find(c => c.id.startsWith('Linux x64')).status, result.release];
  };
  assert.deepEqual(run('success', 'success'), ['PASS', 'PASS', 'BLOCKED']);
  for (const state of ['failure', 'skipped', 'cancelled', undefined]) {
    assert.notEqual(run('success', state)[0], 'PASS');
    assert.notEqual(run(state, 'success')[1], 'PASS');
  }
  assert.deepEqual(run('success', 'success', ''), ['FAIL', 'FAIL', 'FAIL']);
  const steps = success();
  steps.consumer.outcome = 'failure';
  assert.equal(evaluate(steps, validators).releaseChecks.find(c => c.id.startsWith('Linux x64')).status, 'FAIL');
});
test('truncated, skipped, duplicated and contradictory TAP cannot pass', () => {
  const tap = fixtureTap(2);
  assert.equal(totals(tap.replaceAll('\n', '\r\n')).pass, 2);
  for (const broken of ['', tap.slice(0, -12), tap + tap, tap.replace('ok 1', 'not ok 1'),
    ...['', '-1', 'NaN', '1e999', '1ms', '9'.repeat(310)].flatMap(value =>
      [tap.replace('duration_ms: 1', 'duration_ms: ' + value), tap.replace('duration_ms 1.5', 'duration_ms ' + value)]),
    tap.replace("  type: 'test'\n", ''), tap.replace("type: 'test'", "type: 'other'"),
    tap.replace("type: 'test'", "type: 'test'\n  type: 'suite'"), tap.replace('  ...', '  ---'),
    tap.replace("type: 'test'", "type: 'suite'"), tap.replace('  ---', '    ---'),
    tap.replace('ok 1 - sample', 'ok 1 - sample # SKIP'), tap.replace('sample', 'sample # TODO'),
    tap.replace('# tests 2', '# tests bogus\n# tests 2'), tap.replace('# suites 0', '# suites 2'),
    tap.replace('1..2', '1..1'), tap.replace('ok 2', 'ok 1'), tap.replace('pass 2', 'pass 1'),
    ...['todo','cancelled','fail','skipped'].map(k => tap.replace(k + ' 0', k + ' 1'))]) {
    assert.throws(() => totals(broken));
  }
});
test('real Node TAP with nested cases is accepted', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-tap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.mjs');
  writeFileSync(file, "import { test } from 'node:test';test('parent', t => t.test('child', () => {}));");
  const hashes = runFiles([file], dir);
  const tap = readFileSync(join(dir, 'results.tap'), 'utf8');
  const cases = readFileSync(join(dir, 'cases.ndjson'), 'utf8');
  const files = [relative(process.cwd(), file).split(sep).join('/')];
  assert.deepEqual(hashes, { tap: sha(tap), cases: sha(cases) });
  const counts = totals(tap);
  assert.equal(counts.tests, 2);
  checkFiles(files, cases, tap);
  assert.throws(() => totals(tap.replace('    ok 1', '    ok 9')));
  assert.throws(() => totals(tap.replace('    1..1', '    1..2')));
  assert.throws(() => checkFiles(files, cases + cases, tap));
  assert.throws(() => checkFiles(files, cases, tap.replace('ok 1 - child', 'ok 1 - other')), /TAP results/);
});

test('invalid groups fail at the producer and retain diagnostics for retry', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'retry.test.mjs');
  const source = "import {test} from 'node:test';";
  for (const [body, marker] of [
    ["test.skip('skip', () => {})", '# skipped 1'], ["test.todo('later')", '# todo 1'],
    ["test('fails', () => { throw Error('intentional'); })", '# fail 1'], ['', '# tests 1'],
  ]) {
    writeFileSync(file, source + body);
    assert.throws(() => runFiles([file], dir));
    assert.ok(readFileSync(join(dir, 'results.tap'), 'utf8').includes(marker));
    const cases = readFileSync(join(dir, 'cases.ndjson'), 'utf8');
    if (!body) assert.equal(cases, '');
    else assert.equal(JSON.parse(cases).counts.passed, 0);
  }
  writeFileSync(file, source + "test('retry', () => {})");
  const path = relative(process.cwd(), file).split(sep).join('/');
  assert.throws(() => runFiles([file], dir, { [path]: ['missing'] }), /Missing check/);
  runFiles([file], dir, { [path]: ['retry'] });
  assert.equal(JSON.parse(readFileSync(join(dir, 'cases.ndjson'))).counts.passed, 1);
});

test('file summaries and TAP reject contradictory fields and noncanonical counters', () => {
  const { manifest, cases, tap } = sampleShard(['test.mjs'], 1, 2, {});
  const check = (data = cases, output = tap) => checkFiles(manifest.files, data, output);
  assert.equal(check().pass, 2);
  for (const end of ['', '\n', '\r\n'])
    assert.equal(check(cases + end, tap.trimEnd() + end).pass, 2);
  for (const extra of ['\uFEFF', '\u00a0', '\n\n', '\n \t']) {
    assert.throws(() => check(cases + extra));
    assert.throws(() => check(cases, tap.trimEnd() + extra));
  }
  for (const extra of [{ status: 'FAIL' }, { platform: 'linux-x64' }])
    assert.throws(() => check(JSON.stringify({ ...JSON.parse(cases), ...extra })));
  for (const extra of [{ status: 'FAIL' }, { errors: 1 }]) {
    const row = JSON.parse(cases);
    Object.assign(row.counts, extra);
    assert.throws(() => check(JSON.stringify(row)));
  }
  for (const [key, value] of [['tests', '2.0'], ['passed', '2e0'], ['failed', '-0'], ['todo', '0.0']]) {
    const edited = cases.replace(new RegExp('"' + key + '":\\d+'), '"' + key + '":' + value);
    assert.notEqual(edited, cases);
    assert.throws(() => check(edited));
  }
  for (const [from, to] of [['# tests 2', '# tests 02'], ['# fail 0', '# fail 00'], ['ok 1 -', 'ok 01 -']]) {
    const edited = tap.replace(from, to);
    assert.notEqual(edited, tap);
    assert.throws(() => totals(edited));
  }
});

test('file summaries agree with ordered TAP even when group totals match', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['a.mjs', 'b.mjs'].map(name => join(dir, name));
  writeFileSync(files[0], "import { test } from 'node:test';test('a # TODO', () => {});test('b', () => {});");
  writeFileSync(files[1], "import { describe, it } from 'node:test';describe('suite', () => it('child', () => {}));");
  runFiles(files, dir);
  const expected = files.map(file => relative(process.cwd(), file).split(sep).join('/'));
  const tap = readFileSync(join(dir, 'results.tap'), 'utf8');
  const cases = readFileSync(join(dir, 'cases.ndjson'), 'utf8');
  assert.equal(checkFiles(expected, cases, tap).tests, 3);
  assert.throws(() => checkFiles(expected, cases.replace('"success":true', '"success":false,"success":true'), tap),
    /Duplicate case summary/);
  const [a, b] = cases.trimEnd().split('\n').map(line => JSON.parse(line));
  const check = rows => checkFiles(expected, rows.map(r => JSON.stringify(r)).join('\n'), tap);
  assert.throws(() => check([b, a]), /out-of-order/);
  assert.throws(() => check([{ ...a, resultsSha256: b.resultsSha256 }, b]), /TAP results/);
  for (const key of ['tests', 'passed', 'topLevel']) {
    a.counts[key]--;
    b.counts[key]++;
  }
  assert.throws(() => check([a, b]), /TAP results/);
});

test('a file boundary cannot split a nested TAP test from its parent', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-tree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['first.mjs', 'second.mjs'].map(name => join(dir, name));
  writeFileSync(files[0], "import {test} from 'node:test';test('first', () => {});");
  writeFileSync(files[1], "import {test} from 'node:test';test('parent', t => t.test('child', () => {}));");
  runFiles(files, dir);
  const tap = readFileSync(join(dir, 'results.tap'), 'utf8'), results = [];
  totals(tap, results);
  const rows = readFileSync(join(dir, 'cases.ndjson'), 'utf8').trimEnd().split('\n').map(JSON.parse);
  const paths = rows.map(r => r.file);
  const check = () => checkFiles(paths, rows.map(row => JSON.stringify(row)).join('\n'), tap);
  assert.equal(check().pass, 3);
  // Move the child to the first file, including its count and digest.
  for (const [i, entries] of [results.slice(0, 2), results.slice(2)].entries()) {
    rows[i].counts.tests = rows[i].counts.passed = entries.length;
    rows[i].resultsSha256 = sha(JSON.stringify(entries));
  }
  assert.throws(check, /boundary/);
});

test('suite results cannot inflate tests or move between files even when totals match', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-types-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['parent.mjs', 'suite.mjs'].map(name => join(dir, name));
  writeFileSync(files[0], "import {test} from 'node:test';test('parent', t => t.test('child', () => {}));");
  writeFileSync(files[1], "import {describe,it} from 'node:test';describe('suite', () => it('case', () => {" +
    "console.log('tests completed');console.log('pass 7');}));it('extra',()=>{});");
  runFiles(files, dir);
  const expected = files.map(file => relative(process.cwd(), file).split(sep).join('/'));
  const tap = readFileSync(join(dir, 'results.tap'), 'utf8');
  const cases = readFileSync(join(dir, 'cases.ndjson'), 'utf8');
  assert.match(tap, /# tests completed/);
  const counts = checkFiles(expected, cases, tap);
  assert.equal(counts.tests, 4);
  assert.equal(counts.suites, 1);
  const inflated = tap.replace('# tests 4', '# tests 5').replace('# suites 1', '# suites 0').replace('# pass 4', '# pass 5');
  assert.throws(() => totals(inflated), /TAP test count/);

  // Exchange two types in one file without changing its counters or result lines.
  const exchanged = tap.replace(/type: 'suite'([\s\S]*?)type: 'test'/, "type: 'test'$1type: 'suite'");
  assert.throws(() => checkFiles(expected, cases, exchanged), /TAP results/);
  const [a, b] = cases.trimEnd().split('\n').map(line => JSON.parse(line));
  for (const key of ['tests', 'passed']) { a.counts[key]--; b.counts[key]++; }
  a.counts.suites++;
  b.counts.suites--;
  const changed = [a, b].map(row => JSON.stringify(row)).join('\n');
  assert.throws(() => checkFiles(expected, changed, tap), /Suite count/);
});

function sampleShard(files, index, tests, names = policy.coreRegressions) {
  const groups = files.map(file => names[file] ?? ['sample']);
  const fill = files.findIndex(file => !Object.hasOwn(names, file));
  groups[fill] = Array(tests - groups.flat().length + 1).fill('sample');
  const tap = fixtureTap(tests, groups.flat());
  const results = tap.split('\n').filter(line => line.startsWith('ok ')).map(line => [line, 'test']);
  let offset = 0;
  const cases = files.map((file, i) => {
    const count = groups[i].length;
    const resultsSha256 = sha(JSON.stringify(results.slice(offset, offset + count)));
    offset += count;
    return JSON.stringify({ file, resultsSha256, success: true, counts: { tests: count, passed: count, failed: 0,
      suites: 0, topLevel: count, cancelled: 0, skipped: 0, todo: 0 } });
  }).join('\n');
  return { manifest: { index, files, head: 'candidate', node: process.version, run: '42',
    attempt: '1', build: sha('build'), testsSha256: sha('inputs'), hashes: { tap: sha(tap), cases: sha(cases) } }, tap, cases };
}
test('CI shard manifests reject conflicting origin, outcome and hash fields', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-shard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 1; i <= shards; i++) mkdirSync(join(dir, 'shards/core-' + i), { recursive: true });
  const { manifest, tap, cases } = sampleShard(partition(coreFiles(), 1), 1, 1300);
  Object.assign(manifest, { build: buildDigest(), testsSha256: testsDigest() });
  const path = name => join(dir, 'shards/core-1', name);
  writeFileSync(path('results.tap'), tap);
  writeFileSync(path('cases.ndjson'), cases);
  const { core } = verify(dir, manifest.head, manifest.run, '2');
  const check = (extra, edit = s => s) => {
    writeFileSync(path('files.json'), edit(JSON.stringify({ ...manifest, ...extra })));
    core();
  };
  // A valid retry reaches the intentionally absent next shard.
  assert.throws(() => check({}), /core-2/);
  for (const extra of [{ local: true }, { platform: 'linux-arm64' }, { success: false }, { status: 'FAIL' },
    { hashes: { ...manifest.hashes, other: sha('other') } }]) {
    assert.throws(() => check(extra), /shard manifest/i);
  }
  for (const value of ['1e0', '1.0'])
    assert.throws(() => check({}, s => s.replace('"index":1', '"index":' + value)), /integer/i);
});

test('every root test file runs once and all shards must match this run and commit', () => {
  const files = coreFiles();
  assert.ok(files.length >= policy.testFiles);
  const minimum = policy.tests + Object.values(policy.coreRegressions).flat().length;
  const per = Math.floor(minimum / shards);
  const items = Array.from({ length: shards }, (_, i) =>
    sampleShard(partition(files, i + 1), i + 1, per + (i < minimum % shards ? 1 : 0)));
  assert.deepEqual(items.flatMap(item => item.manifest.files).sort(), files);
  const verifyParts = () => checkCore(files, i => items[i - 1], {
    head: 'candidate', run: '42', attempt: '2', build: sha('build'), testsSha256: sha('inputs'),
  });
  items[1].manifest.attempt = '2';
  const retried = verifyParts();
  assert.equal(retried.pass, 10211);
  assert.deepEqual(retried.parts.slice(0, 2).map(p => p.attempt), ['1', '2']);
  for (const [file, names] of Object.entries(policy.coreRegressions)) {
    const i = items.findIndex(item => item.manifest.files.includes(file));
    const original = items[i];
    const change = entries => {
      items[i] = sampleShard(original.manifest.files, i + 1, retried.parts[i].pass,
        { ...policy.coreRegressions, [file]: entries });
    };
    change(names.toReversed());
    assert.equal(verifyParts().pass, minimum);
    change(names.with(0, 'unrelated passing case'));
    assert.throws(verifyParts, /Missing check/);
    change([...names, names[0]]);
    assert.throws(verifyParts, /Duplicate check/);
    items[i] = original;
  }
  const first = items[0];
  for (const wrong of [{ attempt: undefined }, { attempt: '0' }, { attempt: '3' },
    { testsSha256: undefined }, { testsSha256: sha('different assertions') },
    { build: sha('different build') }, { run: '41' }, { head: 'old' }, { index: 2 }, { node: 'v22' },
    { files: first.manifest.files.slice(1) }, { files: items[1].manifest.files }]) {
    items[0] = { ...first, manifest: { ...first.manifest, ...wrong } };
    assert.throws(verifyParts);
  }
  items[0] = { ...first, tap: items.at(-1).tap };
  assert.throws(verifyParts, /TAP digest/);
  items[0] = { ...first, cases: items.at(-1).cases };
  assert.throws(verifyParts, /Case digest/);
  items[0] = sampleShard(first.manifest.files, 1, retried.parts[0].pass - 1);
  assert.throws(verifyParts, /Below PR 21/);
  items[0] = first;
  items.pop();
  assert.throws(verifyParts);
});
function architectureReport(files) {
  const modules = files.filter(file => file.endsWith('.js')).length;
  return { status: 'PASS', baseline: policy.rf4, schemas: 11, modules, declarations: modules, checks: policy.architecture,
    adapters: ['s52', 's53', 's54', 's54.1', 's54.2'],
    cycles: ['src/adapters/plugin-contract.ts -> src/contracts/schemas.ts',
      'src/contracts/schemas.ts -> src/adapters/plugin-contract.ts'],
    limits: 'Static calls and literal imports only. Runtime compatibility requires separate executable tests.',
    unchanged_test_files: 39, revised_test_files: [...policy.rf4Revisions].reverse() };
}

test('RF4 checks cannot be replaced by unrelated checks or another revision', () => {
  const files = buildFiles(), valid = architectureReport(files);
  assert.equal(checkArchitecture(valid, files).checks, 11);
  for (const change of [{ unchanged_test_files: 54 }, { revised_test_files: undefined },
    { unchanged_test_files: 40, revised_test_files: policy.rf4Revisions.filter(name => name !== 'tests/diagnostics/camoufox-session.mjs') },
    { revised_test_files: ['tests/other.mjs', ...policy.rf4Revisions.slice(1)] },
    { revised_test_files: [policy.rf4Revisions[1], ...policy.rf4Revisions.slice(1)] }]) {
    assert.throws(() => checkArchitecture({ ...valid, ...change }, files));
  }
  assert.throws(() => checkArchitecture({ ...valid, baseline: policy.baseline }, files));
  assert.throws(() => checkArchitecture({ ...valid, checks: ['other', ...valid.checks.slice(1)] }, files), /Missing check/);
  assert.throws(() => checkArchitecture({ ...valid, modules: 2, declarations: 2 }, files));
});

test('RF4 architecture evidence matches the event schema, dependency cycles and compiled paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-architecture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = buildFiles(), valid = architectureReport(files);
  const { architecture } = verify(dir);
  const check = data => architecture(writeEvidence(dir, 'architecture.json', data));
  assert.equal(check(valid).checks, 11);
  for (const change of [
    { adapters: undefined }, { adapters: [] }, { adapters: [...valid.adapters].reverse() },
    { adapters: [...valid.adapters, 'unknown'] }, { cycles: undefined }, { cycles: [] },
    { cycles: [valid.cycles[0], valid.cycles[0]] }, { cycles: [...valid.cycles, 'src/index.ts -> src/index.ts'] },
    { limits: undefined }, { limits: 'All runtime behaviour verified' }, { success: false },
    { checks: [...valid.checks, 'unrelated'] },
  ]) assert.throws(() => check({ ...valid, ...change }), JSON.stringify(change));
  for (const ext of ['.js', '.d.ts']) {
    const wrong = files.map(name => name === 'dist/index' + ext ? 'dist/unrelated' + ext : name);
    assert.throws(() => checkArchitecture(valid, wrong));
  }
  assert.throws(() => check(JSON.stringify(valid).replace('"schemas":11', '"schemas":11.0')), /integer/i);
  assert.equal(check(valid).checks, 11);
});

function writeEvidence(dir, name, content) {
  const bytes = typeof content === 'string' ? content : JSON.stringify(content);
  writeFileSync(join(dir, name), bytes);
  return { sha256: sha(bytes) };
}

test('an incomplete CI test log cannot pass the reporting gate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rules } = verify(dir);
  const save = tap => writeEvidence(dir, 'report-tests.tap', tap);
  const n = policy.rules.length;
  const tap = fixtureTap(n, policy.rules);
  const outputs = save(tap);
  assert.equal(rules(outputs).pass, policy.rules.length);
  assert.throws(() => rules(), /step output/);
  assert.throws(() => rules({ sha256: sha('other') }), /step output/);
  const corrupt = Buffer.from(tap.replace('ok 1 -', '# corrupted\nok 1 -'));
  corrupt[corrupt.indexOf('corrupted')] = 0xff;
  writeFileSync(join(dir, 'report-tests.tap'), corrupt);
  assert.throws(() => rules({ sha256: sha(corrupt) }), /utf-8/i);
  // A suite carrying a required name and an unrelated passing test cannot replace that test.
  const replacement = fixtureTap(n + 1, [...policy.rules, 'unrelated'])
    .replace("type: 'test'", "type: 'suite'").replace('# suites 0', '# suites 1')
    .replace('# tests ' + (n + 1), '# tests ' + n).replace('# pass ' + (n + 1), '# pass ' + n);
  assert.throws(() => rules(save(replacement)), /Missing check/);
  for (const broken of ['', fixtureTap(100), tap.replace(policy.rules[0], 'unrelated'),
    tap.replace(policy.rules[0], policy.rules[1]), tap.replace('ok 1 -', 'not ok 1 -')]) {
    const changed = save(broken);
    assert.throws(() => rules(outputs), /step output/);
    assert.throws(() => rules(changed));
  }
});
test('G12 preserves the original read-only counters and the single schema status line', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-tokens-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { readonly, schemas } = verify(dir);
  const run = (check, file, text) => {
    writeFileSync(join(dir, file), text);
    return check({ sha256: sha(text) });
  };
  const original = JSON.stringify({
    test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
    events: 0, network: 0, existing_file_unchanged: true, journal_unchanged: true,
    initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
    sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
    restored: { status: 'success', network: 1 },
  });
  run(readonly, 'readonly.json', original);
  for (const [field, token] of [['"network":0', '0e0'], ['"network":1', '1.0'], ['"events":0', '-0']]) {
    assert.throws(() => run(readonly, 'readonly.json', original.replace(field, field.slice(0, -1) + token)), /integer/);
  }
  const line = 'Schemas verified: ' + policy.schemas;
  const hashes = Object.fromEntries(readdirSync('schemas').map(f => ['schemas/' + f, sha(readFileSync('schemas/' + f))]));
  writeEvidence(dir, 'baseline.json', { sha256: hashes });
  for (const end of ['', '\n', '\r\n']) assert.equal(run(schemas, 'schemas.txt', line + end).schemas, policy.schemas);
  for (const text of ['\uFEFF' + line, ' ' + line, line + '\n\n', line + '\u00a0', line + '\r'])
    assert.throws(() => run(schemas, 'schemas.txt', text));
});

test('recorded reports remain consistent while their supporting evidence is checked', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-group-'));
  const { schemas } = verify(dir);
  const report = join(dir, 'schemas.txt'), baseline = join(dir, 'baseline.json');
  const bytes = Buffer.from('Schemas verified: ' + policy.schemas);
  const outputs = { sha256: sha(bytes) };
  const hashes = Object.fromEntries(readdirSync('schemas').map(name => {
    const path = 'schemas/' + name;
    return [path, sha(readFileSync(path))];
  }));
  const read = fs.readFileSync;
  let change;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (change && path instanceof URL && path.pathname.includes('/schemas/')) {
      fs.truncateSync(change);
      change = undefined;
    }
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  for (const file of [report, baseline]) {
    writeFileSync(report, bytes);
    writeEvidence(dir, 'baseline.json', { sha256: hashes });
    assert.equal(schemas(outputs).schemas, policy.schemas);
    change = file;
    assert.throws(() => schemas(outputs), /evidence changed/);
    assert.equal(change, undefined);
  }
});

test('completed CI checks keep their reports and supporting files until the final decision', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-final-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hashes = Object.fromEntries(readdirSync('schemas').map(name => {
    const path = 'schemas/' + name;
    return [path, sha(readFileSync(path))];
  }));
  const check = change => withEvidenceFiles(dir, (read, group) => {
    const { schemas } = verify(dir, undefined, undefined, undefined, false, group);
    const text = 'Schemas verified: ' + policy.schemas;
    writeFileSync(join(dir, 'schemas.txt'), text);
    writeEvidence(dir, 'baseline.json', { sha256: hashes });
    assert.equal(schemas({ sha256: sha(text) }).schemas, policy.schemas);
    if (change) fs.truncateSync(join(dir, change));
    return read('summary.md').toString();
  });
  writeFileSync(join(dir, 'summary.md'), 'complete');
  for (const file of ['schemas.txt', 'baseline.json']) {
    assert.throws(() => check(file), /evidence changed/);
    assert.equal(check(), 'complete');
  }
});

test('A29 parent verifies the worker package and raw files through handoff', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-stability-'));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, 'stability/raw'), { recursive: true });
  const name = 'web-collector-core-' + JSON.parse(readFileSync('package.json')).version + '.tgz';
  const raw = 'stability/raw/observer.ndjson';
  const output = writeEvidence(dir, 'stability/stability.json', {});
  const { stability } = verify(dir, 'head', 'run', '1', true);
  const evidence = { inputs: { packageSha256: sha('package') }, hashes: { 'observer.ndjson': sha('records') } };
  let response, change;
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(args, ['.github/ci/stability.mjs', '--verify', dir, 'head', 'run', '1']);
    if (change) fs.truncateSync(join(dir, change));
    return Buffer.from(JSON.stringify(response));
  });
  syncBuiltinESMExports();
  const check = (result, file) => {
    writeFileSync(join(dir, name), 'package');
    writeFileSync(join(dir, raw), 'records');
    response = result;
    change = file;
    return stability(output);
  };
  assert.throws(() => check({ ...evidence, hashes: {} }), /different files/);
  assert.throws(() => check({ ...evidence, inputs: { packageSha256: sha('other') } }), /different package/);
  for (const file of [raw, name]) {
    assert.throws(() => check(evidence, file), /evidence changed/);
    assert.deepEqual(check(evidence), { ...evidence, reportSha256: output.sha256 });
  }
});

test('A21 requires evidence of unchanged files and denied operations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { readonly } = verify(dir);
  const save = (name, data) => writeEvidence(dir, name + '.json', data);
  const a21 = { test: 'A21', access: 'EACCES', mode: '0500', writable: false, status: 'STORAGE_ERROR',
    events: 0, network: 0, existing_file_unchanged: true, journal_unchanged: true,
    initialized: { writable: false, denied: ['collect', 'resume', 'export'] },
    sync_denied: { mode: '0300', parents: ['root', 'runs'], access: 'EACCES' },
    restored: { status: 'success', network: 1 } };
  readonly(save('readonly', a21));
  for (const change of [{ writable: true }, { status: 'success' }, { network: 1 },
    { journal_unchanged: false }, { initialized: { writable: false, denied: [] } }, { restored: null }]) {
    const outputs = save('readonly', { ...a21, ...change });
    assert.throws(() => readonly(outputs));
  }
});

function compatibilityFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'report-rf4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { compatibility } = verify(dir);
  const { version } = JSON.parse(readFileSync('package.json'));
  writeEvidence(dir, 'baseline.json', { version });
  const files = ['config.json', 'state.json', 'events.jsonl', 'records.jsonl', 'run.sqlite'];
  const hashes = run => Object.fromEntries(files.map(file => [file, sha(run + file)]));
  const terminal = hashes('terminal'), paused = hashes('paused');
  paused['config.json'] = terminal['config.json'];
  const valid = { status: 'PASS', checks: policy.compatibility, previous_commit: policy.rf4,
    previous_runtime: 'rf3', current_runtime: version.split('-').at(-1), journal_format: 4,
    sessions: [
      { phase: 'save', runtime: 'rf3', requests: 1, records: 1, cookieSent: false, cookieStored: true },
      { phase: 'reuse', runtime: version.split('-').at(-1), requests: 1, records: 1, cookieSent: true, cookieStored: true },
      { phase: 'reopen', runtime: version.split('-').at(-1), requests: 1, records: 1, cookieSent: true, cookieStored: true },
    ],
    terminal_content_sha256: terminal, terminal_after_inspect_sha256: terminal,
    paused_content_sha256: paused, paused_after_inspect_sha256: paused };
  const check = change => compatibility(writeEvidence(dir, 'compatibility.json',
    typeof change === 'string' ? change : { ...valid, ...change }));
  return { dir, files, terminal, paused, valid, check };
}

test('RF4 inspection must preserve both original runs from the first read', t => {
  const { files, terminal, valid, check } = compatibilityFixture(t);
  assert.equal(check({}).checks, 10);
  for (const sessions of [undefined, valid.sessions.slice(0, 2), valid.sessions.toReversed()])
    assert.throws(() => check({ sessions }), /Invalid RF4 session evidence/);
  for (const [i, row] of valid.sessions.entries()) {
    for (const change of [{ runtime: 'other' }, { requests: 2 }, { records: 0 },
      { cookieSent: !row.cookieSent }, { cookieStored: false }, { cookie: 'unexpected' }]) {
      const sessions = valid.sessions.with(i, { ...row, ...change });
      assert.throws(() => check({ sessions }), /Invalid RF4 session evidence/);
    }
  }
  for (const change of [{ previous_runtime: 'unknown' }, { terminal_content_sha256: null },
    { checks: valid.checks.slice(1) }, { paused_content_sha256: terminal, paused_after_inspect_sha256: terminal }]) {
    assert.throws(() => check(change));
  }
  for (const run of ['terminal', 'paused']) {
    const before = run + '_content_sha256', after = run + '_after_inspect_sha256';
    assert.throws(() => check({ [after]: undefined }));
    for (const file of files) {
      const changed = { ...valid[before], [file]: sha('changed') };
      assert.throws(() => check({ [after]: changed }), /changed during inspection/);
      for (const value of [undefined, 'invalid']) {
        const broken = { ...valid[before], [file]: value };
        assert.throws(() => check({ [before]: broken, [after]: broken }));
      }
    }
  }
});
test('RF4 compatibility evidence binds both fixtures and the current runtime to the checkout', t => {
  const { dir, files, terminal, paused, valid, check } = compatibilityFixture(t);
  assert.equal(check({}).checks, 10);
  for (const file of files) {
    const copy = { ...paused, [file]: file === 'config.json' ? sha('other config') : terminal[file] };
    assert.throws(() => check({ paused_content_sha256: copy, paused_after_inspect_sha256: copy }), file);
  }
  assert.throws(() => check({ success: false }));
  assert.throws(() => check({ checks: [...valid.checks, 'unrelated'] }));
  assert.throws(() => check(JSON.stringify(valid).replace('"journal_format":4', '"journal_format":4e0')), /integer/i);
  writeEvidence(dir, 'baseline.json', { version: '0.1.0-other' });
  assert.throws(() => check({ current_runtime: 'other' }));
  writeEvidence(dir, 'baseline.json', { version: '9.9.9-' + valid.current_runtime });
  assert.throws(() => check({}));
});
test('archive must match bytes and cross-language checks from fresh consumer', () => {
  const bytes = Buffer.from('verified build');
  const checks = [...policy.consumer];
  const report = { status: 'PASS', package: 'verified.tgz', checks, inspectedRuns: 18,
    files: 1, assets: 1, buildFiles: 1, consumerDependencies: {}, consumerNotices: {},
    sha256: createHash('sha256').update(bytes).digest('hex') };
  for (const inspectedRuns of [undefined, 0, 1, 17, 19, 22, '18', true])
    assert.throws(() => checkConsumer({ ...report, inspectedRuns }, report.package, bytes), /Reinstalled/);
  assert.equal(checkConsumer(report, report.package, bytes).checks, 47);
  for (const change of [{ failure: true }, { review: { status: 'FAIL' } }])
    assert.throws(() => checkConsumer({ ...report, ...change }, report.package, bytes), /consumer report fields/);
  assert.throws(() => checkConsumer({ ...report, checks: [...checks, 'extra'] }, report.package, bytes),
    /Unexpected consumer/);
  for (const name of checks)
    assert.throws(() => checkConsumer({ ...report, checks: checks.filter(x => x !== name) }, report.package, bytes));
  for (const browserProbes of [{}, null, false])
    assert.throws(() => checkConsumer({ ...report, browserProbes }, report.package, bytes), /browser/i);
  for (const name of policy.browserConsumer)
    assert.throws(() => checkConsumer({ ...report, checks: [...checks, name] }, report.package, bytes), /browser/i);
  assert.throws(() => checkConsumer(report, report.package, Buffer.from('other build')));
  assert.throws(() => checkConsumer(report, 'other.tgz', bytes));
  checks.splice(checks.indexOf('relocated-batch-python'), 1, 'unrelated');
  assert.throws(() => checkConsumer(report, report.package, bytes));
});

test('step output binds successful producer bytes and never promotes failed output', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'report-record-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'artifacts/ci'), { recursive: true });
  const output = join(cwd, 'output');
  const script = fileURLToPath(new URL('./record.mjs', import.meta.url));
  const run = source => spawnSync(process.execPath, [script, 'sample.json', '-e', source],
    { cwd, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
  const good = run("process.stdout.write('ok\\n')");
  assert.equal(good.status, 0, good.stderr);
  const expected = 'sha256=' + sha('ok\n') + '\n';
  assert.equal(readFileSync(output, 'utf8'), expected);
  assert.equal(readFileSync(join(cwd, 'artifacts/ci/sample.json'), 'utf8'), 'ok\n');
  assert.equal(run("process.stdout.write('ok\\n');process.exitCode=1").status, 1);
  assert.equal(run('').status, 1);
  assert.equal(readFileSync(output, 'utf8'), expected);
});

function consumerFixture() {
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const rows = Object.entries(lock.packages).filter(([path]) => path)
    .map(([path, { version, license, integrity }]) => ({ path, version, license, integrity, installed: true }));
  const check = items => checkResolution(consumerReport(items, lock));
  const replace = (target, change) => {
    assert.ok(target);
    return rows.map(row => row === target ? { ...row, ...change } : row);
  };
  return { lock, rows, check, replace, other: 'sha512-' + Buffer.alloc(64, 1).toString('base64') };
}

test('a self-consistent consumer inventory must include installed direct pins', () => {
  const { lock, rows, check, replace, other } = consumerFixture();
  assert.equal(check(rows), Object.keys(lock.packages[''].dependencies).length);
  assert.throws(() => check([]), /direct dependency/);
  const first = rows.find(row => row.path === 'node_modules/@crawlee/basic');
  const nested = { ...first, path: 'node_modules/' + lock.name + '/' + first.path };
  for (const change of [{ installed: false }, { version: '0.0.0' }, { license: 'changed' },
    { integrity: undefined }, { integrity: other }]) {
    assert.throws(() => check(replace(first, change)), /direct dependency/);
  }
  check([...replace(first, { version: '3.0.0', integrity: other }), nested]);
  assert.throws(() => check([...rows, { ...nested, integrity: other }]), /direct dependency/);
  check([...rows, { ...nested, installed: false }]);
});

test('consumer evidence must resolve required children and preserve locked package identities', () => {
  const { lock, rows, check, replace, other } = consumerFixture();
  const child = rows.find(row => row.path === 'node_modules/@apify/consts');
  assert.throws(() => check(rows.filter(row => row !== child)), /Missing dependency/);
  assert.throws(() => check(replace(child, { installed: false })), /Missing dependency/);
  assert.throws(() => check(replace(child, { version: '0.0.0' })), /Inconsistent metadata/);
  for (const change of [{ license: '', integrity: other }, { integrity: 'sha512-invalid' },
    { integrity: other.slice(0, -3) + 'B==' }]) {
    assert.throws(() => check(replace(child, change)), /@apify\/consts/);
  }
  for (const path of ['node_modules/../bad', 'node_modules/' + lock.name, 'node_modules/absent/' + child.path]) {
    assert.throws(() => check([...rows, { ...child, path, integrity: other }]));
  }
  check(replace(child, { version: '3.3.2', integrity: other }));
  check(replace(rows.find(row => row.path === 'node_modules/fsevents'), { installed: false }));
});

test('exact child versions resolve from the importing package during installation and replay', t => {
  const { rows, check, replace } = consumerFixture();
  const outer = rows.find(r => r.path === 'node_modules/playwright-core');
  const inner = rows.find(r => r.path === 'node_modules/playwright/node_modules/playwright-core');
  assert.notEqual(outer.version, inner.version);
  const withoutInner = rows.filter(r => r !== inner);
  assert.throws(() => check(withoutInner), /Exact dependency playwright-core/);
  assert.throws(() => check(replace(inner, { ...outer, path: inner.path })), /Exact dependency playwright-core/);
  check(withoutInner.map(r => r === outer ? { ...inner, path: outer.path } : r));

  const dir = mkdtempSync(join(tmpdir(), 'nested-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { name: 'fixture', version: '1.0.0', license: 'MIT', dependencies: { parent: '1.0.0' }, devDependencies: {} };
  const packages = { '': project };
  const verify = () => verifyTree(dir, { ...project, packages, lockfileVersion: 3 }, project);
  const install = (path, version, dependencies = {}) => {
    const local = { name: path.split('/').at(-1), version, license: 'MIT', dependencies };
    packages[path] = { ...local, resolved: 'https://example.test/pkg.tgz', integrity: inner.integrity };
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, 'package.json'), JSON.stringify(local));
  };
  install('node_modules/parent', '1.0.0', { child: '1.0.0' });
  install('node_modules/child', '1.0.0');
  assert.equal(verify().length, 2);
  install('node_modules/parent/node_modules/child', '1.0.1');
  assert.throws(verify, /Exact dependency child/);
  install('node_modules/parent', '1.0.0', { child: '^1.0.0' });
  assert.equal(verify().length, 3);
  install('node_modules/parent/node_modules/child', '2.0.0');
  assert.throws(verify, /Dependency range child/);
});

test('a prior package with the same version and file sizes cannot replace this build', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'report-pack-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'ci-fixture', version: '1.0.0' }));
  writeFileSync(join(cwd, 'index.js'), 'export default 1');
  const npm = process.env.npm_execpath;
  const args = ['pack', '--ignore-scripts', '--offline', '--json'];
  const pack = JSON.parse(execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, { cwd }));
  rmSync(join(cwd, pack[0].filename));
  checkPack(pack, cwd);
  writeFileSync(join(cwd, 'index.js'), 'export default 2');
  assert.throws(() => checkPack(pack, cwd), /checkout and build/);
});

test('a group must execute the committed inputs and leave them unchanged', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'report-inputs-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=disabled-hooks',
    '-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgSign=false', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  const write = (file, bytes) => writeFileSync(join(cwd, file), bytes);
  const input = 'tests/input.test.mjs';
  const original = "import{test}from'node:test';test('same name',()=>{});";
  for (const dir of ['tests', 'dist', 'artifacts/core']) mkdirSync(join(cwd, dir), { recursive: true });
  write('.gitignore', 'tests/ignored.mjs\n');
  write('dist/index.js', 'export {};');
  write('dist/index.d.ts', 'export {};');
  write(input, original);
  git('init', '--quiet');
  const commit = () => {
    git('add', '--', input, '.gitignore');
    git('commit', '--quiet', '-m', 'fixture');
    env.GITHUB_SHA = git('rev-parse', 'HEAD');
  };
  const script = fileURLToPath(new URL('./core.mjs', import.meta.url));
  function run(expected) {
    const r = spawnSync(process.execPath, [script, '1'], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, expected, r.stderr);
    const info = JSON.parse(readFileSync(join(cwd, 'artifacts/core/files.json')));
    assert.equal(Boolean(info.hashes), expected === 0);
    if (expected) assert.match(r.stderr, /Uncommitted build or test inputs|Untracked source or test input/);
  }
  commit();
  run(0);
  write(input, original + ' // uncommitted');
  run(1);
  git('add', '--', input);
  run(1);
  write(input, original);
  git('add', '--', input);
  write('tests/ignored.mjs', 'export {};');
  run(1);
  rmSync(join(cwd, 'tests/ignored.mjs'));
  write(input, original + "import{writeFileSync}from'node:fs';writeFileSync('tests/extra.mjs','');");
  commit();
  run(1);
  assert.equal(readFileSync(join(cwd, 'tests/extra.mjs'), 'utf8'), '');
});

test('separate browser and A28 outcomes never promote skipped or unverified work', () => {
  const state = (job, test, audit, outcome = 'skipped') => {
    const pair = browserOutcomes({ outcome }, { BROWSER_OUTCOME: job, REGRESSION_OUTCOME: test,
      NETWORK_OUTCOME: audit, BROWSER_SHA256: 'abc', NETWORK_SHA256: 'def' });
    const result = evaluate({ ...success(), ...pair }, validators);
    return [result.ci, ...['browsers', 'network'].map(id => result.checks.find(r => r.id === id).status)];
  };
  assert.deepEqual(state('failure', 'failure', 'skipped'), ['FAIL', 'FAIL', 'NOT_RUN']);
  assert.deepEqual(state('failure', 'skipped', 'skipped'), ['FAIL', 'FAIL', 'NOT_RUN']);
  assert.deepEqual(state('failure', 'cancelled', 'skipped'), ['FAIL', 'FAIL', 'NOT_RUN']);
  assert.deepEqual(state('failure', 'skipped', 'cancelled'), ['FAIL', 'FAIL', 'BLOCKED']);
  assert.deepEqual(state('skipped', 'skipped', 'skipped'), ['BLOCKED', 'NOT_RUN', 'NOT_RUN']);
  assert.deepEqual(state('cancelled', 'cancelled', 'skipped'), ['BLOCKED', 'BLOCKED', 'NOT_RUN']);
  assert.deepEqual(state('failure', 'success', 'failure'), ['FAIL', 'BLOCKED', 'FAIL']);
  assert.deepEqual(state('success', 'success', 'success', 'success'), ['PASS', 'PASS', 'PASS']);
  assert.deepEqual(state('success', 'success', 'success', 'skipped'), ['BLOCKED', 'BLOCKED', 'BLOCKED']);
  assert.deepEqual(state('success', 'success', 'success', 'cancelled'), ['BLOCKED', 'BLOCKED', 'BLOCKED']);
  assert.deepEqual(state('success', 'success', 'success', ''), ['FAIL', 'FAIL', 'FAIL']);
  assert.deepEqual(state('success', 'success', 'skipped', 'skipped'), ['BLOCKED', 'BLOCKED', 'NOT_RUN']);
  assert.deepEqual(state('cancelled', 'success', 'success'), ['BLOCKED', 'BLOCKED', 'BLOCKED']);
  for (const job of ['skipped', undefined, '', 'unknown']) {
    assert.deepEqual(state(job, 'success', 'success'), ['FAIL', 'FAIL', 'FAIL']);
    assert.deepEqual(state(job, 'success', 'skipped'), ['FAIL', 'FAIL', 'NOT_RUN']);
  }
  for (const regression of ['failure', 'cancelled', 'skipped', '', undefined]) {
    for (const transfer of ['success', 'failure', 'cancelled', 'skipped', '']) {
      const [ci, , audit] = state('success', regression, 'success', transfer);
      assert.deepEqual([ci, audit], ['FAIL', 'FAIL']);
    }
  }
  assert.deepEqual(state('success', 'success', 'success', 'failure'), ['FAIL', 'FAIL', 'FAIL']);
  assert.deepEqual(state('success', 'success', '', 'success'), ['FAIL', 'PASS', 'FAIL']);
  assert.deepEqual(state('failure', 'success', 'success', 'success'), ['FAIL', 'FAIL', 'FAIL']);
});
