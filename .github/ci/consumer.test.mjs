import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkInstall, checkUninstalled, dataDigest, windowsLaunchers } from '../../scripts/consumer-lifecycle.mjs';
import { checkPagedExport, checkReinstalledHistory, jsonLines } from '../../scripts/cli-delivery.mjs';
import { cleanupVerifier } from '../../scripts/consumer-cleanup.mjs';
import { checkWindowsHistory, nativeRun } from './windows-consumer.mjs';

const empty = { private: true, type: 'module' };
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const lock = packages => ({ lockfileVersion: 3, packages });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, '应用 project'), modules = join(root, 'node_modules');
  const bin = join(modules, '.bin'), scope = join(modules, '@scope');
  mkdirSync(bin, { recursive: true });
  mkdirSync(scope);
  const manifest = join(root, 'package.json'), visible = join(root, 'package-lock.json');
  const hidden = join(modules, '.package-lock.json');
  write(manifest, empty);
  write(visible, lock({}));
  write(hidden, lock({}));
  return { dir, root, modules, bin, scope, manifest, visible, hidden };
}

test('Uninstall permits empty npm scaffolding but rejects residual packages, shims and linked scopes', t => {
  const { root, modules, bin, scope, dir } = fixture(t);
  const check = () => checkUninstalled(root);
  check();
  for (const path of [join(modules, 'leaf'), join(modules, '.hidden'), join(scope, 'leaf'),
    ...['', '.cmd', '.ps1'].map(ext => join(bin, 'web-collector' + ext)), join(bin, 'other')]) {
    writeFileSync(path, '');
    assert.throws(check, /Residual consumer installation/);
    unlinkSync(path);
  }
  const target = join(dir, 'elsewhere');
  mkdirSync(target);
  const link = join(modules, '@linked');
  symlinkSync(target, link, 'junction');
  assert.throws(check, /Residual consumer installation/);
  unlinkSync(link);
  check();
});

test('Uninstall checks the complete application manifest and both dependency locks', t => {
  const { root, manifest, visible, hidden } = fixture(t);
  const check = () => checkUninstalled(root);
  for (const section of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    write(manifest, { ...empty, [section]: { leaf: '1.0.0' } });
    assert.throws(check, /manifest not restored/);
  }
  write(manifest, empty);
  for (const file of [visible, hidden]) {
    for (const doc of [lock({ 'node_modules/leaf': {} }), { ...lock({}), dependencies: { leaf: {} } },
      lock({ '': { dependencies: { leaf: '1' } } }), lock([]), { lockfileVersion: 2, packages: {} }]) {
      write(file, doc);
      assert.throws(check);
    }
    write(file, lock({}));
  }
  check();
  unlinkSync(hidden);
  check();
  unlinkSync(visible);
  assert.throws(check, /npm metadata/);
});

function launchers(bin) {
  const prefix = join(bin, 'web-collector');
  const target = '"$basedir/../web-collector-core/dist/cli/index.js"';
  const files = {
    [prefix]: 'exec node ' + target + ' "$@"',
    [prefix + '.ps1']: '& node ' + target + ' $args',
    [prefix + '.cmd']: 'node "%dp0%\\..\\web-collector-core\\dist\\cli\\index.js" %*\r\n',
  };
  for (const [file, text] of Object.entries(files)) writeFileSync(file, text);
  return files;
}

test('Windows npm launchers require all three relative targets and stable contents', t => {
  const { bin } = fixture(t);
  const files = launchers(bin);
  const read = () => windowsLaunchers(bin);
  const initial = read();
  for (const [path, text] of Object.entries(files)) {
    unlinkSync(path);
    assert.throws(read, /Missing installed command/);
    const wrong = text.replace('web-collector-core', 'other');
    for (const broken of ['', 'exit 0', wrong, text + '\n' + wrong]) {
      writeFileSync(path, broken);
      assert.throws(read, /Invalid Windows command target/);
    }
    writeFileSync(path, text + '\n');
    assert.notEqual(read(), initial);
    writeFileSync(path, text);
    assert.equal(read(), initial);
  }
});

function history(t) {
  const { dir } = fixture(t);
  const data = join(dir, '采集 data');
  const ids = ['1', '2'].map(n => '00000000-0000-4000-8000-00000000000' + n);
  // Both successful jobs deliver one record. Status and counts cannot tell them apart.
  const rows = ['cli', 'python'].map(operation => ({ mode: 'http', operation, status: 'success', records: 1 }));
  const states = new Map();
  const runs = ids.map((id, i) => {
    const run = join(data, 'runs', id);
    mkdirSync(run, { recursive: true });
    const record = { run_id: id, payload: { title: 'fixture ' + i } };
    const state = { run_id: id, status: rows[i].status, counts: { records: 1 }, seq: 3 };
    const events = [
      { run_id: id, seq: 1, type: 'run_started', data: {} },
      { run_id: id, seq: 2, type: 'record_committed', data: record },
      { run_id: id, seq: 3, type: 'run_finished', data: state },
    ];
    states.set(id, state);
    write(join(run, 'state.json'), state);
    writeFileSync(join(run, 'events.jsonl'), events.map(e => JSON.stringify(e) + '\n').join(''));
    writeFileSync(join(run, 'records.jsonl'), JSON.stringify(record) + '\n');
    const db = new DatabaseSync(join(run, 'run.sqlite'));
    try {
      db.exec('CREATE TABLE events(seq INTEGER, json TEXT); CREATE TABLE records(id INTEGER, json TEXT, acknowledged INTEGER)');
      for (const e of events) db.prepare('INSERT INTO events VALUES (?,?)').run(e.seq, JSON.stringify(e));
      db.prepare('INSERT INTO records VALUES (1,?,1)').run(JSON.stringify(record));
    } finally { db.close(); }
    return nativeRun(rows[i], events);
  });
  const read = (root, id) => {
    assert.equal(root, data);
    return Buffer.from(JSON.stringify(states.get(id)));
  };
  const expected = { cmd: 2, powershell: 2, sh: 2 };
  assert.deepEqual(checkWindowsHistory(data, runs, rows, read), expected);
  return { data, ids, runs, rows, states, read, expected };
}

function deliveries(t) {
  const { data, ids, states, read } = history(t);
  const expected = ids.map((id, i) => {
    const lines = name => jsonLines(readFileSync(join(data, 'runs', id, name + '.jsonl')), name);
    // Model a CLI delivery and a Python delivery with no raw event stream.
    return { summary: states.get(id), records: lines('records'), events: i ? undefined : lines('events') };
  });
  return { data, ids, expected, inspect: id => read(data, id) };
}

test('Reinstalled commands must read every retained task and match strict output to the original delivery', async t => {
  const { data, ids, expected, inspect } = deliveries(t);
  const calls = [];
  assert.equal(await checkReinstalledHistory(data, expected, async id => {
    calls.push(id);
    return inspect(id);
  }), 2);
  assert.deepEqual(calls, ids);
  for (const tasks of [[], expected.slice(1), [expected[0], expected[0]]])
    await assert.rejects(checkReinstalledHistory(data, tasks, inspect), /inventory differs/);
  const second = inspect(ids[1]);
  for (const output of [inspect(ids[0]), Buffer.from('{"seq":1,' + second.toString().slice(1)),
    Buffer.concat([second, second]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), second])]) {
    await assert.rejects(checkReinstalledHistory(data, expected, id => id === ids[1] ? output : inspect(id)),
      { message: 'Reinstalled consumer failed to verify run 2' });
  }
  assert.equal(await checkReinstalledHistory(data, expected, inspect), 2);
});

test('Reinstalled task history rejects changed projections, journals and substituted deliveries', async t => {
  const { data, ids, expected, inspect } = deliveries(t);
  const check = () => checkReinstalledHistory(data, expected, inspect);
  for (const name of ['events.jsonl', 'records.jsonl', 'state.json', 'run.sqlite']) {
    const path = join(data, 'runs', ids[1], name);
    const original = readFileSync(path);
    writeFileSync(path, readFileSync(join(data, 'runs', ids[0], name)));
    await assert.rejects(check(), /failed to verify run 2/);
    writeFileSync(path, original);
  }
  for (const change of [
    rows => rows[0].events[0].data.extra = true,
    rows => rows[1].records = rows[0].records,
    rows => rows[1].summary.seq++,
  ]) {
    const changed = structuredClone(expected);
    change(changed);
    await assert.rejects(checkReinstalledHistory(data, changed, inspect), /failed to verify run/);
  }
  assert.equal(await check(), 2);
});

function exportFixture(t) {
  const { dir } = fixture(t);
  const id = '00000000-0000-4000-8000-000000000001';
  const target = join(dir, 'exports', id);
  mkdirSync(target, { recursive: true });
  const summary = { seq: 7, lifecycle_state: 'completed', status: 'success', coverage: 'complete' };
  const records = ['一, "two"\n三', 'second'].map((title, i) => ({
    schema_version: '4', run_id: id, record_key: 'key' + i, source_id: 'discovery', source_record_id: null,
    url: 'https://example.test/' + i, collected_at: '2026-01-01T00:00:00.000Z', published_at: null,
    content_hash: 'hash' + i, payload: { title, nested: [0, null, false] },
  }));
  // Regenerate the digest even for invalid exports. The file and the export
  // report agree, so only checking the original delivery can detect the error.
  function check(format, text, changes = {}) {
    const bytes = Buffer.from(text);
    const name = 'test.' + format;
    writeFileSync(join(target, name), bytes);
    const report = { run_id: id, snapshot_seq: 7, run_state: 'completed', run_status: 'success', coverage: 'complete',
      records: 2, format, csv_formula_escaped: format === 'csv', export_id: 'test', path: 'exports/' + id + '/' + name,
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...changes };
    return checkPagedExport(dir, { id, summary, records }, format, report);
  }
  return { records, check };
}

test('Installed JSON and JSONL exports must match the snapshot and every delivered field in order', t => {
  const { records, check } = exportFixture(t);
  for (const format of ['json', 'jsonl']) {
    const encode = rows => format === 'json' ? JSON.stringify(rows) : rows.map(r => JSON.stringify(r)).join('\n') + '\n';
    const valid = encode(records);
    const message = 'Export records differ from delivery: ' + format;
    assert.equal(check(format, valid), 'test.' + format);
    for (const change of [{ run_id: 'other' }, { snapshot_seq: 8 }, { run_status: 'failed' }, { run_state: 'paused' },
      { coverage: 'partial' }, { csv_formula_escaped: true }, { records: 3 }, { format: 'csv' }, { path: 'other' },
      { bytes: 0 }, { sha256: 'other' }])
      assert.throws(() => check(format, valid, change), /Export (report|file) differs/);
    for (const altered of [encode(records.toReversed()), encode([records[0], records[0]]), encode(records.slice(1)),
      valid.replace('second', 'SECOND'), valid.replace('false', 'true'), valid.replace('hash0', 'hash1'),
      valid.replace('"title":', '"title":"duplicate","title":'), valid.slice(0, -1), Buffer.from([0xff])])
      assert.throws(() => check(format, altered), { message });
    assert.equal(check(format, valid), 'test.' + format);
  }
});

test('Installed CSV exports reconcile every display column and the embedded record with delivery', t => {
  const { records, check } = exportFixture(t);
  const header = 'schema_version,run_id,record_key,source_id,source_record_id,url,collected_at,published_at,content_hash,record_json';
  const row = r => [r.schema_version, r.run_id, r.record_key, r.source_id, '', r.url, r.collected_at, '', r.content_hash,
    '"' + JSON.stringify(r).replaceAll('"', '""') + '"'].join(',');
  const valid = [header, ...records.map(row), ''].join('\r\n');
  assert.equal(check('csv', valid), 'test.csv');
  assert.throws(() => check('csv', valid, { csv_formula_escaped: false }), /Export report differs/);
  for (const altered of [valid.replace('source_id,', 'run_id,'), valid.replace('hash0', 'hash1'),
    valid.replace('discovery,,', 'discovery,foreign,'), valid.replace('key0,', 'key0,extra,'),
    valid.replace('second', 'SECOND'), valid.replace('""title"":', '""title"":0,""title"":'),
    valid.replace(row(records[0]), row(records[1])), valid + '\r\n', valid.slice(0, -3), Buffer.from([0xff])])
    assert.throws(() => check('csv', altered), { message: 'Export records differ from delivery: csv' });
  assert.equal(check('csv', valid), 'test.csv');
});

function cleanupFixture(t) {
  const dir = join(fixture(t).dir, 'cleanup-data');
  const ids = ['1', '2', '3'].map(n => '00000000-0000-4000-8000-00000000000' + n);
  const deliveries = ids.map((run_id, i) => {
    for (const root of i === 1 ? ['runs', 'exports'] : ['runs']) {
      mkdirSync(join(dir, root, run_id), { recursive: true });
      writeFileSync(join(dir, root, run_id, 'file'), 'abc');
    }
    return [
      { type: 'run_started', seq: 1, run_id, data: { source_id: 'source' + i } },
      { type: 'run_finished', seq: 2, run_id, data: { seq: 2, run_id, counts: { records: 0 } } },
    ];
  });
  writeFileSync(join(dir, 'maintenance.sqlite'), '');
  const exported = new Map([['file', createHash('sha256').update('abc').digest('hex')]]);
  const start = (files = exported) => cleanupVerifier(dir, deliveries.slice(0, 2), files, deliveries.slice(2));
  const verify = start();
  const paths = id => id === ids[1] ? ['runs/' + id, 'exports/' + id] : ['runs/' + id];
  const preview = {
    execution_supported: true, scan_complete: true, retain_days: 7, generated_at: '2026-01-01T00:00:00.000Z',
    totals: { candidates: 0, protected: 4, estimated_reclaimable_bytes: 0 },
    entries: ids.map((run_id, i) => ({
      run_id, paths: paths(run_id), decision: 'protected', reason: 'not_expired',
      source_id: 'source' + i, snapshot_seq: 2, lifecycle_state: 'completed',
      local_retain_days: 7, source_max_days: null, eligible_after: '2026-01-08T00:00:00.000Z',
      bytes: i === 1 ? 6 : 3, files: i === 1 ? 2 : 1,
    })),
  };
  preview.entries.push({ run_id: null, paths: ['maintenance.sqlite'], decision: 'protected', reason: 'out_of_scope' });
  verify.preview(preview);
  const receiptFile = id => join(dir, 'cleanup', id, 'receipt.json');
  function remove(i) {
    const run_id = ids[i], other = ids[1 - i], files = 1 + i, bytes = files * 3;
    for (const path of paths(run_id)) rmSync(join(dir, path), { recursive: true });
    mkdirSync(join(dir, 'cleanup', run_id), { recursive: true });
    const receipt = { schema_version: '1', run_id, operation_id: '10000000-0000-4000-8000-00000000000' + i,
      state: 'completed', source_id: 'source' + i, snapshot_seq: 2, items: [], files, bytes,
      created_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:00:01.000Z' };
    const file = receiptFile(run_id);
    write(file, receipt);
    const result = { status: 'completed', scan_complete: true,
      totals: { deleted_runs: 1, protected: 3, pending: 0, failed: 0, deleted_bytes: bytes, deleted_files: files },
      entries: [
        { run_id, paths: paths(run_id), outcome: 'deleted', reason: 'expired', bytes, files,
          receipt_path: 'cleanup/' + run_id + '/receipt.json' },
        { run_id: other, paths: i ? ['cleanup/' + other] : paths(other), outcome: 'protected',
          reason: 'not_selected', receipt_path: null, bytes: 0, files: 0 },
        { run_id: null, paths: ['maintenance.sqlite'], outcome: 'protected',
          reason: 'out_of_scope', receipt_path: null, bytes: 0, files: 0 },
        { run_id: ids[2], paths: paths(ids[2]), outcome: 'protected',
          reason: 'not_selected', receipt_path: null, bytes: 0, files: 0 },
      ] };
    return { receipt, file, result };
  }
  return { dir, ids, verify, remove, preview, start };
}

test('Cleanup preview accounts for every delivery and leaves the original files intact', t => {
  const { dir, ids, verify, preview, start } = cleanupFixture(t);
  assert.throws(() => start(new Map()), /export inventory differs/);
  for (const mutate of [
    r => r.scan_complete = false, r => r.totals.protected--, r => r.entries.pop(),
    r => r.entries[2] = r.entries[1], r => r.entries[1].paths.pop(), r => r.entries[0].bytes++,
    r => r.entries[2].source_id = 'changed', r => r.entries[2].snapshot_seq++,
    r => r.entries[1].eligible_after = r.generated_at, r => r.entries[1].decision = 'candidate',
  ]) {
    const changed = structuredClone(preview);
    mutate(changed);
    assert.throws(() => verify.preview(changed), /Cleanup preview/);
  }
  const file = join(dir, 'exports', ids[1], 'file');
  writeFileSync(file, 'abd');
  assert.throws(() => start(), /Export changed before cleanup/);
  assert.throws(() => verify.preview(preview), /Read-only cleanup/);
  writeFileSync(file, 'abc');
  verify.preview({ ...preview, entries: preview.entries.toReversed() });
});

test('Cleanup detects changes to protected runs and exports before the next deletion', t => {
  const { dir, ids, verify, remove, start } = cleanupFixture(t);
  const unpreviewed = start();
  for (const i of [0, 1]) {
    const { result } = remove(i);
    const lock = join(dir, 'maintenance.sqlite');
    writeFileSync(lock, 'unexpected');
    assert.throws(() => verify.applied(result), /Protected cleanup scope changed/);
    writeFileSync(lock, '');
    if (!i) assert.throws(() => unpreviewed.applied(result), /Unexpected cleanup execution/);
    const remaining = [join(dir, 'runs', ids[2])];
    if (!i) remaining.push(join(dir, 'runs', ids[1]), join(dir, 'exports', ids[1]));
    for (const path of remaining) {
      const file = join(path, 'file');
      writeFileSync(file, 'abd');
      assert.throws(() => verify.applied(result), /Protected cleanup data changed/);
      writeFileSync(file, 'abc');
      renameSync(file, join(path, 'other'));
      assert.throws(() => verify.applied(result), /Protected cleanup data changed/);
      renameSync(join(path, 'other'), file);
    }
    verify.applied(result);
    const extra = join(dir, 'exports', 'unexpected');
    mkdirSync(extra);
    assert.throws(verify.unchanged, /Read-only cleanup/);
    rmSync(extra, { recursive: true });
    verify.unchanged();
  }
  verify.reinstalled();
});

test('Cleanup results and receipts must match the original tasks, exports and deletion totals', t => {
  const { ids, verify, remove } = cleanupFixture(t);
  const first = remove(0);
  verify.applied(first.result);
  assert.throws(verify.reinstalled, /Missing cleanup result/);
  const { receipt, file, result } = remove(1);
  for (const mutate of [
    r => r.status = 'partial', r => r.scan_complete = false, r => r.totals.deleted_files--,
    r => r.entries[0].run_id = ids[0], r => r.entries[0].paths.pop(), r => r.entries[0].receipt_path = null,
    r => r.entries[2] = r.entries[1], r => r.entries[1].bytes++, r => r.entries[1].outcome = 'deleted',
  ]) {
    const changed = structuredClone(result);
    mutate(changed);
    assert.throws(() => verify.applied(changed));
  }
  for (const change of [{ run_id: ids[0] }, { operation_id: first.receipt.operation_id }, { source_id: 'other' },
    { snapshot_seq: 1 }, { bytes: 3 }, { files: 1 }, { items: [{}] }, { state: 'deleting' }, { finished_at: null }]) {
    write(file, { ...receipt, ...change });
    assert.throws(() => verify.applied(result));
  }
  // Even a consistent undercount across the report and receipt misses the export.
  write(file, { ...receipt, files: 1 });
  result.totals.deleted_files--;
  result.entries[0].files--;
  assert.throws(() => verify.applied(result), /Cleanup entries differ/);
});

test('Reinstalled cleanup rejects swapped receipts and remaining original or staged files', t => {
  const { dir, ids, verify, remove } = cleanupFixture(t);
  const first = remove(0);
  verify.applied(first.result);
  const second = remove(1);
  verify.applied(second.result);
  verify.reinstalled();
  write(first.file, second.receipt);
  write(second.file, first.receipt);
  assert.throws(verify.reinstalled, { message: 'Cleanup receipt changed' });
  write(first.file, first.receipt);
  write(second.file, second.receipt);
  for (const path of ['runs/' + ids[0], 'exports/' + ids[1], 'cleanup/' + ids[1] + '/exports', 'cleanup/extra']) {
    mkdirSync(join(dir, path));
    assert.throws(verify.reinstalled);
    rmSync(join(dir, path), { recursive: true });
  }
  verify.reinstalled();
});

test('Windows inspect binds unique native run IDs to rows and the entire run inventory', t => {
  const { data, ids, runs, rows, read } = history(t);
  let calls = 0;
  const probe = () => { calls++; };
  for (const invalid of [[], ids.slice(1), [ids[0], ids[0]], [ids[0], 'bad&exit'], [ids[0], null],
    [ids[0], ids[1].replace(/2$/, '3')]]) {
    const input = invalid.map((id, i) => ({ ...runs[i], id }));
    assert.throws(() => checkWindowsHistory(data, input, rows, probe));
  }
  assert.equal(calls, 0);
  assert.throws(() => checkWindowsHistory(data, runs.toReversed(), rows, read));
  assert.throws(() => checkWindowsHistory(data, runs, rows.toReversed(), read));
  mkdirSync(join(data, 'runs', 'extra'));
  assert.throws(() => checkWindowsHistory(data, runs, rows, read), /inventory/);
});

test('Windows inspect rejects altered summaries and missing projections without printing fixture data', t => {
  const { data, ids, runs, rows, states, read, expected } = history(t);
  const run = join(data, 'runs', ids[1]);
  const check = (probe = read) => checkWindowsHistory(data, runs, rows, probe);
  for (const broken of [() => { throw Error('private-fixture'); }, () => Buffer.from('private-fixture'),
    () => read(data, ids[0]), () => Buffer.from(JSON.stringify({ ...states.get(ids[1]), seq: 99 })),
    () => Buffer.from(read(data, ids[1]).toString().replace('{', '{"seq":1,'))]) {
    assert.throws(() => check((root, id) => id === ids[0] ? read(root, id) : broken()),
      { message: 'Windows cmd failed to verify native run 2' });
  }
  for (const file of ['events.jsonl', 'records.jsonl', 'run.sqlite', 'state.json']) {
    const path = join(run, file);
    renameSync(path, path + '.old');
    assert.throws(check, { message: 'Windows journal failed to verify native run 2' });
    renameSync(path + '.old', path);
    assert.deepEqual(check(), expected);
  }
});

test('Windows history rejects substituted projections and journals even when both summary counts match', t => {
  const { data, ids, runs, rows, read, expected } = history(t);
  const check = () => checkWindowsHistory(data, runs, rows, read);
  const dir = i => join(data, 'runs', ids[i]);
  for (const name of ['events.jsonl', 'records.jsonl', 'run.sqlite', 'state.json']) {
    const file = join(dir(0), name);
    const original = readFileSync(file);
    writeFileSync(file, readFileSync(join(dir(1), name)));
    assert.throws(check, { message: 'Windows journal failed to verify native run 1' });
    writeFileSync(file, original);
    assert.deepEqual(check(), expected);
  }
  // Change both projections and the SQLite journal together. Only the live
  // observation still carries the original record.
  const change = s => s.replace('fixture 0', 'fixture X');
  for (const name of ['events.jsonl', 'records.jsonl']) {
    const file = join(dir(0), name);
    writeFileSync(file, change(readFileSync(file, 'utf8')));
  }
  const db = new DatabaseSync(join(dir(0), 'run.sqlite'));
  try {
    db.exec("UPDATE events SET json=replace(json,'fixture 0','fixture X'); UPDATE records SET json=replace(json,'fixture 0','fixture X')");
  } finally { db.close(); }
  assert.throws(check, { message: 'Windows journal failed to verify native run 1' });
});

test('Windows history invokes every launcher for every task and rejects any isolated read failure', t => {
  const { data, ids, runs, rows, read, expected } = history(t);
  const calls = [];
  const check = probe => checkWindowsHistory(data, runs, rows, probe);
  assert.deepEqual(check((root, id, name) => {
    calls.push([id, name]);
    return read(root, id);
  }), expected);
  assert.deepEqual(calls, ids.flatMap(id => ['cmd', 'powershell', 'sh'].map(name => [id, name])));
  for (const [target, launcher] of calls) {
    assert.throws(() => check((root, id, name) =>
      id === target && name === launcher ? read(root, ids.find(key => key !== id)) : read(root, id)),
    { message: 'Windows ' + launcher + ' failed to verify native run ' + (ids.indexOf(target) + 1) });
  }
});

test('Windows npm launchers must forward exactly the supplied arguments in every dispatch branch', t => {
  const { bin } = fixture(t);
  const files = launchers(bin);
  for (const [path, text] of Object.entries(files)) {
    const args = path.endsWith('.cmd') ? '%*' : path.endsWith('.ps1') ? '$args' : '"$@"';
    for (const bad of ['', 'other', args + ' extra']) {
      writeFileSync(path, text + '\n' + text.replace(args, bad));
      assert.throws(() => windowsLaunchers(bin), /Invalid Windows command/);
    }
    writeFileSync(path, text);
  }
  windowsLaunchers(bin);
});

function installed(t) {
  const f = fixture(t);
  const name = 'web-collector-core', path = 'node_modules/' + name;
  const spec = 'file:../sample.tgz', dependencies = { [name]: spec };
  const present = { [path]: { resolved: spec }, 'node_modules/leaf': { version: '1.0.0' } };
  const current = lock({ '': { dependencies }, ...present, 'node_modules/foreign': { optional: true } });
  const cli = join(f.root, path, 'dist/cli/index.js');
  mkdirSync(join(cli, '..'), { recursive: true });
  writeFileSync(cli, 'fixture', { mode: 0o755 });
  const command = join(f.bin, 'web-collector' + (process.platform === 'win32' ? '.cmd' : ''));
  if (process.platform === 'win32') launchers(f.bin);
  else symlinkSync(cli, command);
  write(f.manifest, { ...empty, dependencies });
  write(f.hidden, lock(present));
  const check = (doc = current) => checkInstall(f.root, join(f.dir, 'sample.tgz'), { name }, doc,
    { 'node_modules/leaf': [] });
  check();
  return { ...f, current, present, path, cli, command, check };
}

test('Installed consumer binds archive, root declaration and only physically installed lock entries', t => {
  const { current, present, path, check, hidden, manifest } = installed(t);
  for (const key of ['', path]) {
    const doc = structuredClone(current);
    doc.packages[key] = {};
    assert.throws(() => check(doc), /Consumer (archive|lock root)/);
  }
  for (const rows of [{}, { [path]: present[path] }, { ...present, 'node_modules/foreign': {} },
    { ...present, 'node_modules/leaf': { version: '2.0.0' } }]) {
    write(hidden, lock(rows));
    assert.throws(check, /Hidden installation lock/);
  }
  write(hidden, lock(present));
  check();
  write(manifest, empty);
  assert.throws(check, /Consumer manifest/);
});

test('Reinstalled CLI must have a usable npm command pointing to the installed entry', t => {
  const { check, cli, command, manifest } = installed(t);
  if (process.platform !== 'win32') {
    chmodSync(cli, 0o644);
    assert.throws(check, { code: 'EACCES' });
    chmodSync(cli, 0o755);
  }
  unlinkSync(command);
  assert.throws(check, /Missing installed command/);
  if (process.platform === 'win32') writeFileSync(command, '');
  else symlinkSync(manifest, command);
  assert.throws(check);
});

test('Uninstall and reinstall preserve every run, projection, session and cleanup artifact', t => {
  const { dir } = fixture(t);
  const data = join(dir, 'data');
  const files = ['runs/first/events.jsonl', 'runs/other/records.jsonl', 'runs/other/run.sqlite',
    'runs/other/state.json', 'exports/other/out.csv', 'sessions/source/native/state.json', 'cleanup/old/receipt.json'];
  for (const path of files) {
    mkdirSync(join(data, path, '..'), { recursive: true });
    writeFileSync(join(data, path), 'abc');
  }
  const saved = dataDigest(data);
  for (const path of files) {
    const file = join(data, path);
    writeFileSync(file, 'xyz');
    assert.notEqual(dataDigest(data), saved);
    writeFileSync(file, 'abc');
    renameSync(file, join(dir, 'held'));
    assert.notEqual(dataDigest(data), saved);
    renameSync(join(dir, 'held'), file);
    assert.equal(dataDigest(data), saved);
  }
  const extra = join(data, 'extra');
  mkdirSync(extra);
  assert.notEqual(dataDigest(data), saved);
  symlinkSync(data, join(extra, 'cycle'), 'junction');
  assert.throws(() => dataDigest(data), /Unexpected consumer data/);
});
