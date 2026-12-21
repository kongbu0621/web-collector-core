import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {globSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, sep} from 'node:path';
import {test} from 'node:test';
import {parseObserver, verify} from '../scripts/verify-stability.mjs';

const raw = readFileSync('docs/evidence/s57-stability.ndjson', 'utf8');
const archive = raw.trimEnd().split('\n').map(JSON.parse);
const historical = JSON.parse(readFileSync('docs/evidence/s57-stability.json', 'utf8'));
const sha = value => createHash('sha256').update(value).digest('hex');

// These in-memory test inputs exercise the checker against the local build.
// Never write them back as observations or use them for historical acceptance.
const paths = ['browsers.lock.json', 'package.json', 'package-lock.json', 'scripts/observe-stability.py',
  'scripts/verify-stability.mjs', 'scripts/install-browsers.mjs',
  'scripts/stability.mjs', 'tests/fixture.mjs', 'tsconfig.json',
  ...globSync(['scripts/fixture_workload.py', 'src/**/*.ts', 'dist/**/*.js'])];
const local = sha(JSON.stringify(Object.fromEntries(paths.sort().map(p => [p.split(sep).join('/'), sha(readFileSync(p))]))));
function fixture() {
  const rows = structuredClone(archive);
  rows[0].inputs = local;
  return rows;
}
const start = rows => rows.find(row => row.type === 'start');
const rounds = rows => rows.filter(row => row.type === 'round');
const windows = rows => rows.filter(row => row.type === 'window');
function reject(change) {
  const rows = fixture();
  change(rows);
  assert.throws(() => verify(rows), assert.AssertionError);
}

test('A29 archive belongs only to its original workload and build', () => {
  assert.equal(sha(raw), historical.sha256);
  if (archive[0].inputs !== local) assert.throws(() => verify(archive), /input mismatch/);
  else assert.deepEqual({sha256: sha(raw), ...verify(archive)}, historical);
  assert.deepEqual(verify(fixture()).window_rss, historical.window_rss);
  reject(rows => { rows[0].inputs = 'other'; });
});

for (const key of ['platform', 'arch']) {
  test('A29 workload browser lock / ' + key, () => reject(rows => { start(rows)[key] = 'different'; }));
}
for (const name of Object.keys(start(archive).versions)) {
  test('A29 version missing or different / ' + name, () => {
    reject(rows => { delete start(rows).versions[name]; });
    reject(rows => { start(rows).versions[name] = 'unavailable'; });
  });
}

// Give both observers the same workload. A simulated long run additionally
// invokes the real independent verifier before its success row is emitted.
function checkRuntime(command, control, pass, long = false) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const script = command === 'A28' ? 'network-audit' : 'stability-observer';
  const result = spawnSync(python, ['-B', 'tests/diagnostics/' + script + '.py',
    long ? 'long-runtime' : 'smoke-runtime', JSON.stringify(control)], {encoding: 'utf8', timeout: 30000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.status, pass ? 0 : 1);
  if (command === 'A28') {
    assert.equal(data.report.code, 0);
    assert.equal(data.report.status, pass ? 'PASS_SAMPLE' : 'NOT_PASSED');
    assert.deepEqual(data.report.pages, pass ? {http: 4, browser: 4, stealth: 4} : {});
  } else {
    assert.equal(data.ok, pass);
    assert.equal(data.eligible, long && pass);
    assert.deepEqual(data.actions, long && pass ? ['verify'] : []);
  }
}

const installed = start(archive).versions;
const identities = [
  ['platform', {platform: 'other'}], ['architecture', {arch: 'other'}],
  ['extra dependency', {versions: {...installed, other: '1.0.0'}}],
  ['different dependency', {versions: {...installed, sax: '1.2.3'}}],
  ['Node only', {versions: {node: installed.node}}],
];
for (const [node, pass] of [
  ['v24.0.0', true], ['v18.0.0', false], ['v24.01.2', false], ['v24.1.02', false],
  ['v24.1.0-rc.1', false], ['v24.１.0', false],
]) {
  identities.push([node, {versions: {...installed, node}}, pass]);
  test('A29 Node identity / ' + node, () => {
    const rows = fixture();
    start(rows).versions.node = node;
    if (pass) assert.equal(verify(rows).structural_checks, 'PASS');
    else assert.throws(() => verify(rows), assert.AssertionError);
  });
}
for (const key of Object.keys(installed)) {
  const versions = {...installed};
  delete versions[key];
  identities.push(['missing ' + key, {versions}], ['unavailable ' + key, {versions: {...installed, [key]: 'unavailable'}}]);
}
for (const [name, identity, pass = false] of identities) {
  for (const command of ['A28', 'A29']) {
    test(command + ' smoke consistency / ' + name, () => checkRuntime(command, {start: identity}, pass));
  }
}
for (const [command, long, elapsed] of [['A28', false, 500], ['A29', false, 500], ['A29', true, 7200500]]) {
  for (const [name, extra_ns, delta, pass] of [
    ['exact', 0, 0, true], ['one ms over', 0, 1, false], ['before half', 499999, 1, false],
    ['half', 500000, 1, false], ['after half', 500001, 1, false], ['before next', 999999, 1, false],
    ['next', 1000000, 1, true], ['after next', 1000001, 1, true], ['overstated', 0, long ? 5 : 7200000, false],
  ]) {
    test(command + ' observer time / ' + (long ? 'long' : 'smoke') + ' / ' + name, () =>
      checkRuntime(command, {end_ms: elapsed + delta, extra_ns}, pass, long));
  }
}

for (const [field, value] of [
  ['cpu', '  '], ['cpu', null], ['utc', 0], ['utc', ['2026-12-12']],
  ['utc', '2026-02-31T00:00:00+00:00'], ['utc', '2026-12-12T01:53:46'],
]) {
  test('A29 invalid observer / ' + field + ' / ' + JSON.stringify(value), () => reject(rows => { rows[0][field] = value; }));
}
for (const [type, field, value] of [
  ['window', 'smoke', true], ['round', 'exit_code', 1], ['start', 'checks_ok', false],
  ['window', 'elapsed_s', 60.333], ['resources', 'peak_cpu_pct', 305.591],
]) {
  test('A29 unexpected metric / ' + type + ' / ' + field, () => reject(rows => {
    rows.find(row => row.type === type)[field] = value;
  }));
}

test('A29 read must precede the next 120 sleeps, even when later samples are slow', () => {
  // The first round ends at 210.426 s. The third sample window ends at
  // 181.28 s and its progress must be read by 241.64 - 60 = 181.64 s.
  reject(rows => { rows[3].rounds_completed = 1; });
  const delayed = fixture();
  delayed[3].rounds_completed = 1;
  for (const row of [...windows(delayed).slice(3), delayed.at(-1)])
    row.elapsed_s = Math.round((row.elapsed_s + 29) * 100) / 100;
  // With only the observer delayed, the last window still says 34 rounds
  // even though it is now after the workload's end. Preserve that negative
  // control, then delay the subsequent rounds and end by the same amount.
  assert.throws(() => verify(delayed), /Window progress/);
  for (const row of [...rounds(delayed).slice(1), delayed.at(-2)]) row.elapsed_ms += 29000;
  assert.equal(verify(delayed).structural_checks, 'PASS');
});

test('A29 sample times cannot spend rounding slack repeatedly', () => {
  reject(rows => { rows[1].elapsed_s = 59.99; });
  const rows = fixture();
  rows[1].elapsed_s = 60;
  rows[2].elapsed_s = 120;
  rows[3].elapsed_s = 180;
  assert.equal(verify(rows).structural_checks, 'PASS');
  reject(rows => {
    rows[1].elapsed_s = 60.01;
    rows[2].elapsed_s = 120;
    rows[3].elapsed_s = 179.99;
  });
});

test('A29 the last half millisecond cannot complete a round early', () => {
  const rows = fixture();
  rows[3].rounds_completed = 1;
  // Window 4 ends by 241645 ms, so window 3 must be read by 181645 ms.
  rounds(rows)[0].elapsed_ms = 181645;
  assert.equal(verify(rows).structural_checks, 'PASS');
  rounds(rows)[0].elapsed_ms++;
  assert.throws(() => verify(rows), assert.AssertionError);
});

test('A29 the unsummarized tail still needs half a second per sample', () => {
  const rows = fixture();
  rows.at(-1).elapsed_s = 7361.86;
  assert.equal(verify(rows).structural_checks, 'PASS');
  rows.at(-1).elapsed_s = 7361.84;
  assert.throws(() => verify(rows), assert.AssertionError);
});

test('A29 all windows must admit the same workload start offset', () => {
  // The first edit requires at least 1.834 s of startup, the other at most
  // 0.790 s. Each alone fits within the observed 1.991 s outside the workload.
  const slow = rows => { for (const row of windows(rows).slice(0, 7)) row.rounds_completed = 0; };
  const fast = rows => { rounds(rows)[2].elapsed_ms = 663500; };
  for (const edit of [slow, fast]) {
    const rows = fixture();
    edit(rows);
    assert.equal(verify(rows).structural_checks, 'PASS');
  }
  reject(rows => { slow(rows); fast(rows); });
});

// The first read is no earlier than 210426 ms on the workload clock.
// Every subsequent read needs another 120 sleeps, independently of the
// rounding of the reported sample timestamps. Keep a nonempty tail.
function progressSpan(count, advance, margin) {
  const rows = fixture();
  rows.splice(count + 1, windows(rows).length - count);
  rows.at(-1).samples = count * 120 + 1;
  for (const [i, w] of windows(rows).entries()) {
    w.elapsed_s = (210430 + 60000 * i) / 1000;
    w.rounds_completed = advance && i >= 4 ? 2 : 1;
  }
  rounds(rows)[advance ? 3 : 2].elapsed_ms = 210426 + (count - 1) * 60000 + margin;
  return rows;
}

for (const [count, advance] of [[8, false], [11, true]]) {
  for (const margin of [-10, -2, -1, 0, 1, 10]) {
    test('A29 progress span / ' + count + ' windows / ' + margin + ' ms', () => {
      const rows = progressSpan(count, advance, margin);
      if (margin < 0) assert.throws(() => verify(rows), /Window progress/);
      else assert.equal(verify(rows).structural_checks, 'PASS');
    });
  }
}

for (const margin of [-1, 0, 1]) {
  test('A29 progress span / exclusive rounding endpoint / ' + margin + ' ms', () => {
    const rows = fixture();
    rows.splice(5, windows(rows).length - 4);
    Object.assign(rows.at(-1), {samples: 481, elapsed_s: 7359.91});
    rows.at(-2).elapsed_ms = 7359907;
    // The workload can start at most 8 ms after the observer. The
    // fourth read cannot be earlier than 420755 ms. If no first row is
    // visible, round two must still lie strictly beyond that read.
    rows[4].elapsed_s = 420.76;
    rows[4].rounds_completed = 0;
    rounds(rows)[1].elapsed_ms = 420746 + margin;
    if (margin <= 0) assert.throws(() => verify(rows), /Window progress/);
    else assert.equal(verify(rows).structural_checks, 'PASS');
  });
}

for (const progress of ['none', 'all']) {
  test('A29 diagnostic progress controls / ' + progress, t => {
    const rows = fixture();
    // Keep four full windows. Only the tail contains the highest RSS.
    rows.splice(5, windows(rows).length - 4);
    rows.at(-1).samples = 481;
    rows.at(-1).peak_rss++;
    if (progress === 'none') {
      rounds(rows)[0].elapsed_ms = 300000;
      for (const window of windows(rows)) window.rounds_completed = 0;
    } else {
      for (const window of windows(rows)) {
        window.elapsed_s = Math.round((window.elapsed_s + 7400) * 100) / 100;
        window.rounds_completed = rounds(rows).length;
      }
      rows.at(-1).elapsed_s += 400;
    }
    assert.equal(verify(rows).structural_checks, 'PASS');
    const directory = mkdtempSync(join(tmpdir(), 'a29-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const path = join(directory, 'control.ndjson');
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const result = spawnSync(process.execPath, ['tests/diagnostics/stability.mjs', path],
      {encoding: 'utf8', timeout: 15000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'PASS');
    for (const name of ['impossible_early_rounds', 'missing_window_progress', 'missing_final_lf', 'embedded_cr'])
      assert.ok(report.rejected.includes(name));
  });
}

test('A29 first complete round at the stop threshold is the last', () => {
  const rows = fixture();
  rows[119].rounds_completed = 33;
  rounds(rows)[33].elapsed_ms = 7199999;
  assert.equal(verify(rows).structural_checks, 'PASS');
  rounds(rows)[33].elapsed_ms++;
  assert.throws(() => verify(rows), assert.AssertionError);
});

test('A29 an empty process sample cannot contribute resident bytes', () => {
  reject(rows => { rows[1].peak_processes = 0; });
});

for (const position of ['first', 'middle', 'last']) {
  for (const [processes, cpu, pass] of [[0, 0, true], [0, 0.01, false], [0, 100, false], [1, 100, true]]) {
    test('A29 CPU window / ' + position + ' / ' + processes + ' processes / ' + cpu, () => {
      const rows = fixture();
      const all = windows(rows);
      const index = {first: 0, middle: Math.floor(all.length / 2), last: all.length - 1}[position];
      Object.assign(all[index], {peak_rss: 0, peak_processes: processes, peak_cpu_pct: cpu});
      if (pass) assert.equal(verify(rows).structural_checks, 'PASS');
      else assert.throws(() => verify(rows), /CPU without an observed process/);
    });
  }
}

for (const key of ['peak_rss', 'peak_processes', 'peak_cpu_pct']) {
  test('A29 full windows explain every global peak / ' + key, () => {
    const rows = fixture(), stats = rows.at(-1);
    stats.samples -= stats.samples % 120;
    assert.equal(verify(rows).structural_checks, 'PASS');
    stats[key]++;
    assert.throws(() => verify(rows), assert.AssertionError);
  });
  for (const remaining of [1, 18, 119]) {
    test('A29 a partial window may contain the peak / ' + key + ' / ' + remaining, () => {
      const rows = fixture(), stats = rows.at(-1);
      stats.samples = windows(rows).length * 120 + remaining;
      stats.elapsed_s = Math.max(stats.elapsed_s, windows(rows).at(-1).elapsed_s + remaining / 2);
      stats[key]++;
      assert.equal(verify(rows).structural_checks, 'PASS');
    });
  }
}

function checkArchive(t, bytes, reason) {
  const dir = mkdtempSync(join(tmpdir(), 'a29-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'control.ndjson');
  writeFileSync(path, bytes);
  for (const script of ['scripts/verify-stability.mjs', 'tests/diagnostics/stability.mjs']) {
    const result = spawnSync(process.execPath, [script, path], {encoding: 'utf8', timeout: 15000});
    assert.ifError(result.error);
    assert.equal(result.status, reason ? 1 : 0, result.stderr);
    if (reason) {
      assert.match(result.stderr, reason);
      assert.equal(result.stdout, '');
    } else {
      const report = JSON.parse(result.stdout);
      assert.equal(report.structural_checks ?? report.status, 'PASS');
      if (script.startsWith('scripts/')) assert.equal(report.sha256, sha(bytes));
    }
  }
}

const stream = raw.replace(archive[0].inputs, local);
const noLF = stream.slice(0, -1);
const crlf = stream.replaceAll('\n', '\r\n');
const bom = '\uFEFF';
for (const [name, bytes, reason] of [
  ['complete', stream],
  ['escaped CR', stream.replace('AMD', 'AMD\\r')],
  ['escaped LF', stream.replace('AMD', 'AMD\\n')],
  ['BOM in string', stream.replace('AMD', 'AMD' + bom)],
  ['last LF lost', noLF, /missing final LF/],
  ['last CR only', noLF + '\r', /missing final LF/],
  ['unfinished whitespace', stream + ' ', /missing final LF/],
  ['first CR', stream.replace('{', '{\r'), /Unexpected CR/],
  ['middle CR', stream.replace('\n', '\n\r'), /Unexpected CR/],
  ['final CR in row', noLF + '\r \n', /Unexpected CR/],
  ['first CRLF', stream.replace('\n', '\r\n'), /Mixed observer/],
  ['last CRLF', noLF + '\r\n', /Expected LF/],
  ['all CRLF', crlf, /Expected LF/],
  ['leading BOM', bom + stream, /Unexpected observer BOM/],
  ['BOM and CRLF', bom + crlf, /Expected LF/],
  ['second BOM', stream.replace('\n', '\n' + bom), /SyntaxError/],
  ['extra blank', stream + '\n', /SyntaxError/],
]) {
  test('A29 archive bytes / ' + name, t => checkArchive(t, bytes, reason));
}

for (const [name, bytes, reason] of [
  ['LF', stream], ['BOM LF', bom + stream], ['CRLF', crlf], ['BOM CRLF', bom + crlf],
  ['missing LF', noLF, /missing final LF/],
  ['truncated CRLF', crlf.slice(0, -1), /missing final LF/],
  ['mixed LF', crlf.replace('\r\n', '\n'), /Mixed observer/],
  ['mixed CRLF', stream.replace('\n', '\r\n'), /Mixed observer/],
  ['stray CR', crlf.replace('{', '{\r'), /Unexpected CR/],
  ['extra CR', crlf.replace('\r\n', '\r\r\n'), /Unexpected CR/],
  ['second BOM', crlf.replace('\n', '\n' + bom), /SyntaxError/],
  ['double BOM', bom + bom + stream, /SyntaxError/],
]) {
  test('A29 legacy text / ' + name, () => {
    const read = () => parseObserver(Buffer.from(bytes), true);
    if (reason) assert.throws(read, reason);
    else assert.deepEqual(read(), fixture());
  });
}

function checkNumberToken(t, field, suffix, valid) {
  const pattern = new RegExp('"' + field + '":[0-9.]+');
  const changed = stream.replace(pattern, token => token + suffix);
  // Plain JSON.parse erases the difference before verify() can see it.
  assert.notEqual(changed, stream);
  assert.deepEqual(changed.trimEnd().split('\n').map(JSON.parse), fixture());
  checkArchive(t, changed, valid ? undefined : new RegExp('integer token for ' + field));
}

for (const [field, suffix] of [
  ['logical_cpus', '.0'], ['memory_bytes', 'e0'], ['rounds_completed', '.0'],
  ['peak_processes', 'e0'], ['peak_rss', '.0'], ['concurrency', 'e0'],
  ['pages', '.0'], ['rounds', 'E+0'], ['elapsed_ms', '.0'], ['http', 'e-0'],
  ['peak', 'e0'], ['node_rss', '.0'], ['samples', 'e0'], ['observed_processes', '.0'],
  ['exit_code', 'e3'], ['surviving', '.0'], ['zombies', 'E-9'],
]) {
  test('A29 integer token / ' + field, t => checkNumberToken(t, field, suffix, false));
}
for (const field of ['sample_seconds', 'elapsed_s', 'peak_cpu_pct']) {
  test('A29 decimal token / ' + field, t => checkNumberToken(t, field, 'e0', true));
}

for (const [name, edit, reason] of [
  ['duplicate exit', s => s.replace('"exit_code":0', '"exit_code":1,"exit_code":0'), /Duplicate/],
  ['escaped duplicate', s => s.replace('"surviving":0', '"surviving":8,"survi\\u0076ing":0'), /Duplicate/],
  ['nested duplicate', s => s.replace('"http":4', '"http":0,"http":4'), /Duplicate/],
  ['underflow', s => s.replace('"exit_code":0', '"exit_code":1e-999'), /lose precision/],
  ['rounded pages', s => s.replace('"pages":420', '"pages":420.00000000000000001'), /lose precision/],
  ['invalid UTF-8', s => { const b = Buffer.from(s); b[b.indexOf('AMD')] = 255; return b; }, /encoded data/],
]) {
  for (const script of ['scripts/verify-stability.mjs', 'tests/diagnostics/stability.mjs']) {
    test('A29 reject malformed bytes before checking the build / ' + script + ' / ' + name, t => {
      const directory = mkdtempSync(join(tmpdir(), 'a29-'));
      t.after(() => rmSync(directory, {recursive: true, force: true}));
      const path = join(directory, 'bad.ndjson');
      const data = Buffer.from(edit(raw));
      assert.ok(!data.equals(Buffer.from(raw)));
      writeFileSync(path, data);
      const result = spawnSync(process.execPath, [script, path], {encoding: 'utf8', timeout: 10000});
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, reason);
      assert.equal(result.stdout, '');
    });
  }
}
