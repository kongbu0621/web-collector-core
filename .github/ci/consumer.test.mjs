import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkInstall, checkUninstalled, dataDigest, windowsLaunchers } from '../../scripts/consumer-lifecycle.mjs';
import { checkReinstalledHistory, jsonLines } from '../../scripts/cli-delivery.mjs';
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
