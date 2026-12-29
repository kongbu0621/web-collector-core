import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {verify} from '../scripts/verify-stability.mjs';
import {fixture} from './fixture.mjs';

const python = process.platform === 'win32' ? 'python' : 'python3';
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 's57-observer-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function observer(name, control = {}) {
  const result = spawnSync(python, ['-B', 'tests/diagnostics/stability-observer.py', name, JSON.stringify(control)],
    {encoding: 'utf8', timeout: 30000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const name of ['exact', 'late', 'early', 'smoke', 'failure', 'missing', 'smoke-missing', 'version', 'platform']) {
  test('A29 observer outcome / ' + name, () => {
    const result = observer(name);
    const pass = ['exact', 'late', 'smoke'].includes(name);
    const eligible = ['exact', 'late', 'version', 'platform'].includes(name);
    assert.equal(result.status, pass ? 0 : 1);
    assert.equal(result.ok, pass);
    assert.equal(result.eligible, eligible);
    assert.deepEqual(result.actions, eligible ? ['verify'] : []);
  });
}
function completeObservation(result) {
  assert.equal(result.status, 0);
  assert.equal(result.ok, true);
  assert.equal(result.canonical, true);
  assert.deepEqual(result.actions, ['verify']);
  assert.equal(result.verified_bytes, true);
}

for (const ending of ['lf', 'crlf']) {
  for (const style of ['plain', 'spaces', 'key', 'value', 'reordered']) {
    test('A29 progress line / ' + ending + ' / ' + style, () => {
      const result = observer('progress-' + ending, {style});
      completeObservation(result);
      assert.deepEqual(result.progress.slice(0, 5), [0, 0, 0, 1, 1]);
      assert.equal(result.progress.at(-1), 35);
    });
  }
  for (const split of [1, 14, 15, -2, -1]) {
    test('A29 progress line / ' + ending + ' / split ' + split, () => {
      const result = observer('progress-' + ending, {split, resume: 300500});
      completeObservation(result);
      assert.deepEqual(result.progress.slice(2, 6), [0, 0, 0, 1]);
    });
  }
}

for (const [at, edit] of [[120000, 'start'], [300000, 'rss'], [300000, 'truncate'],
  [300000, 'partial'], [7200500, 'start'], [7200500, 'rss']]) {
  test('A29 changed prefix / ' + at + ' / ' + edit, () => {
    const partial = edit === 'partial' ? {split: 20, resume: 360500} : {};
    const result = observer('rewrite', {at, edit, ...partial});
    assert.equal(result.status, 'ValueError');
    assert.equal(result.ok, null);
    assert.deepEqual(result.actions, at === 7200500 ? [] : ['terminate', 'wait']);
  });
}

for (const [encoding, newline] of [['utf-8', '\n'], ['utf-8', '\r\n'], ['utf-8-sig', '\n'],
  ['utf-16', '\n'], ['utf-16-le', '\r\n'], ['utf-32', '\n'], ['ascii', '\r']]) {
  for (const name of ['output', 'smoke-output']) {
    test('A29 output bytes / ' + name + ' / ' + encoding + ' / ' + JSON.stringify(newline), () => {
      const result = observer(name, {encoding, newline});
      if (name === 'output') completeObservation(result);
      else {
        assert.equal(result.status, 0);
        assert.equal(result.ok, true);
        assert.equal(result.canonical, true);
        assert.deepEqual(result.actions, []);
      }
    });
  }
}
for (const size of [1, 7, 64, 128, 0, -1, null, 'oversize']) {
  test('A29 output bytes / write ' + size, () => {
    const result = observer('write', {size});
    if (size > 0) completeObservation(result);
    else {
      assert.equal(result.status, 'OSError');
      assert.deepEqual(result.actions, ['terminate', 'wait']);
      assert.equal(result.ok, null);
    }
  });
}

for (const name of ['duplicate', 'smoke-duplicate', 'rounded', 'smoke-truncated', 'long-truncated',
  'smoke-unicode-lines', 'long-unicode-lines']) {
  test('A29 observer rejects ambiguous child output / ' + name, () => {
    const result = observer(name);
    assert.equal(result.status, 'ValueError');
    assert.equal(result.ok, null);
  });
}
for (const name of ['smoke-crlf', 'long-crlf']) {
  test('A29 complete child lines / ' + name, () => {
    const result = observer(name);
    assert.equal(result.status, 0);
    assert.equal(result.ok, true);
    assert.equal(result.eligible, name === 'long-crlf');
  });
}
for (const name of ['round-bool', 'end-bool', 'peak', 'peak-bool', 'rss', 'rss-missing', 'limits', 'start', 'extra']) {
  test('A29 invalid smoke report / ' + name, () => {
    const result = observer('smoke-' + name);
    assert.equal(result.status, 1);
    assert.equal(result.ok, false);
    assert.equal(result.eligible, false);
    assert.deepEqual(result.actions, []);
  });
}
for (const [name, seen, peak, rss] of [
  ['gone', 0, 0, 0], ['no-readings', 2, 0, 0], ['all-zombies', 2, 0, 0], ['zero-rss', 2, 2, 0],
  ['root-only', 1, 1, 1024], ['idle', 2, 2, 2048],
]) {
  test('A29 smoke sampling / ' + name, () => {
    const result = observer('smoke-' + name);
    assert.equal(result.status, rss ? 0 : 1);
    assert.equal(result.ok, rss > 0);
    assert.equal(result.eligible, false);
    assert.deepEqual([result.seen, result.peak, result.rss], [seen, peak, rss]);
    if (name === 'idle') assert.equal(result.cpu, 0);
  });
}
// The process can exit after the first status check without either resource
// read throwing. A zero RSS alone does not imply that a process exited.
for (const transition of ['stable', 'zombie', 'gone', 'reused']) {
  for (const rss of [0, 8192]) {
    for (const pids of [[11], [10, 11]]) {
      test('A29 resource snapshot / ' + transition + ' / ' + rss + ' / ' + pids.length, () => {
        const result = observer('smoke-snapshot', {transition, rss, pids});
        const stable = transition === 'stable' ? pids.length : 0;
        const other = 2 - pids.length;
        const bytes = stable * rss + other * 1024;
        assert.equal(result.status, bytes ? 0 : 1);
        assert.equal(result.ok, bytes > 0);
        assert.equal(result.seen, 2);
        assert.equal(result.peak, stable + other);
        assert.equal(result.cpu, stable * 600 + other * 10);
        assert.equal(result.rss, bytes);
        assert.equal(result.zombies, 0);
      });
    }
  }
}
for (const transition of ['zombie', 'gone', 'reused']) {
  for (const at of [500, 60000, 60500, 7200500]) {
    test('A29 resource snapshot / ' + transition + ' / window ' + at, () => {
      const result = observer('snapshot', {transition, at});
      completeObservation(result);
      assert.deepEqual([result.seen, result.peak, result.cpu, result.rss], [3, 2, 20, 2048]);
      assert.deepEqual(result.windows, Array(120).fill(20));
    });
  }
}
for (const transition of ['zombie', 'stable']) {
  test('A29 resource snapshot / survives / ' + transition, () => {
    const result = observer('snapshot', {transition, at: 60000, survives: true});
    assert.equal(result.status, 1);
    assert.equal(result.seen, 3);
    assert.equal(result.peak, transition === 'zombie' ? 2 : 3);
    assert.equal(result.zombies, Number(transition === 'zombie'));
    assert.equal(result.surviving, Number(transition === 'stable'));
    assert.deepEqual(result.actions, []);
  });
}
test('A29 resource snapshot / status denied after read', () => {
  const result = observer('snapshot', {transition: 'denied', at: 60000});
  assert.equal(result.status, 'PermissionError');
  assert.deepEqual(result.actions, ['terminate', 'wait']);
  assert.equal(result.ok, null);
});

// The root consumes 10% of a core. Change only the child and the sampling interval.
for (const [name, peak] of Object.entries({
  gap: 20, delay: 20, partial: 20, duplicate: 20, reuse: 90, regress: 30, parallel: 160,
})) {
  test('A29 CPU accounting / ' + name, () => {
    const result = observer('smoke-cpu-' + name);
    assert.equal(result.status, 0);
    assert.equal(result.seen, name === 'reuse' ? 3 : 2);
    assert.equal(result.cpu, peak);
  });
}
test('A29 CPU accounting / sample missed across window boundary', () => {
  const result = observer('cpu-window');
  assert.equal(result.status, 0);
  assert.equal(result.cpu, 20);
  assert.deepEqual(result.windows, Array(120).fill(20));
});
for (const name of ['report-empty', 'report-wrong', 'report-rejected']) {
  test('A29 observer requires a matching verification result / ' + name, () => {
    const result = observer(name);
    assert.deepEqual(result.actions, ['verify']);
    assert.equal(result.eligible, true);
    assert.equal(result.status, 1);
    assert.equal(result.ok, false);
  });
}

function checkReport(name, control, ok = false) {
  const result = observer(name, control);
  assert.deepEqual(result.actions, ['verify']);
  assert.equal(result.eligible, true);
  assert.equal(result.unchanged, name !== 'late-input');
  assert.equal(result.ok, ok);
  assert.equal(result.status, ok ? 0 : 1);
}
for (const name of ['minimal', 'changed', 'removed', 'rounded', 'duplicate', 'utf16', 'sorted']) {
  test('A29 verifier response / ' + name, () => checkReport('report-' + name, {}, name === 'sorted'));
}
for (const path of ['rounds', 'pages', 'elapsed_ms', 'per_backend',
  'resources.samples', 'resources.peak_rss', 'resources.peak_cpu_pct', 'resources.observed_processes',
  'resources.surviving', 'resources.zombies', 'resources.exit_code',
  ...['node_rss', 'window_rss', 'window_processes'].flatMap(section =>
    ['quarter_samples', 'first_median', 'last_median'].map(key => section + '.' + key))]) {
  test('A29 verifier response / ' + path, () => checkReport('report-edit', {path: path.split('.')}));
}
for (const [path, change] of [
  ['resources', {remove: true}], ['window_rss', {remove: true}], ['node_rss.last_median', {remove: true}],
  ['resources.inputs_unchanged', {value: 1}], ['resources.exit_code', {value: false}],
  ['resources.checks_ok', {value: false}], ['resources.smoke', {value: 0}], ['limits', {value: ' '}],
]) {
  test('A29 verifier response / malformed ' + path, () => checkReport('report-edit', {path: path.split('.'), ...change}));
}

for (const path of ['rounds', 'pages', 'elapsed_ms', 'per_backend', 'resources.samples', 'resources.peak_rss',
  'resources.peak_processes', 'resources.observed_processes', 'resources.surviving', 'resources.zombies',
  'resources.exit_code', 'node_rss.quarter_samples', 'window_rss.quarter_samples', 'window_processes.quarter_samples',
  'resources.elapsed_s', 'resources.peak_cpu_pct', 'node_rss.first_median', 'window_rss.last_median']) {
  const decimal = /elapsed_s$|peak_cpu_pct$|_median$/.test(path);
  test('A29 report number / ' + path, () =>
    checkReport('report-edit', {path: path.split('.'), as_float: true}, decimal));
}

const verifierInputs = ['package.json', 'scripts/verify-stability.mjs', 'scripts/install-browsers.mjs'];
for (const file of [...verifierInputs, 'scripts/fixture_workload.py', 'scripts/observe-stability.py',
  'scripts/stability.mjs', 'tests/fixture.mjs', 'browsers.lock.json', 'package-lock.json',
  'tsconfig.json', 'src/index.ts', 'dist/index.js']) {
  test('A29 late input / ' + file, () => checkReport('late-input', {file}));
}
test('A29 late input / removed', () => checkReport('late-input', {file: 'scripts/stability.mjs', remove: true}));
for (const name of ['zombie', 'reaped', 'became-zombie']) {
  test('A29 observer process identity / ' + name, () => {
    const result = observer(name);
    assert.equal(result.seen, 3);
    assert.equal(result.peak, name === 'became-zombie' ? 3 : 2);
    assert.equal(result.zombies, name === 'reaped' ? 0 : 1);
    assert.equal(result.ok, name === 'reaped');
    assert.equal(result.status, name === 'reaped' ? 0 : 1);
    if (name === 'zombie') {
      // The independent long-run checker is not invoked during smoke tests.
      const short = observer('smoke-zombie');
      assert.equal(short.zombies, 1);
      assert.equal(short.status, 1);
      assert.equal(short.ok, false);
      assert.deepEqual(short.actions, []);
    }
  });
}
for (const name of ['denied', 'timeout']) {
  test('A29 observer joins child on sampling failure / ' + name, () => {
    const result = observer(name);
    assert.equal(result.status, 'PermissionError');
    assert.deepEqual(result.actions, name === 'denied' ? ['terminate', 'wait'] : ['terminate', 'wait', 'kill', 'wait']);
    assert.equal(result.ok, null);
  });
}

// Exercise the actual workload loop and disk readers in a private directory.
// Only the clock, fixture and collector are replaced. The JSON decoder is real.
function workload(t, fault, {flags, control = {}} = {}) {
  const cwd = temp(t);
  for (const dir of ['scripts', 'tests', 'dist/adapters']) mkdirSync(join(cwd, dir), {recursive: true});
  copyFileSync('scripts/stability.mjs', join(cwd, 'scripts/stability.mjs'));
  copyFileSync('tests/diagnostics/stability-workload.mjs', join(cwd, 'dist/index.js'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({type: 'module', version: control.pkg ?? '0.1.0-s54.2'}));
  const long = control.round > 1 || ['threshold', 'reused-run', 'old-hit'].includes(fault) || fault.startsWith('clock:');
  const args = ['scripts/stability.mjs', ...(flags ?? (long ? [] : ['--smoke']))];
  // Supply only the expected lock so selecting the wrong platform fails.
  const armSmoke = args[1] === '--smoke' && process.platform === 'linux' && process.arch === 'arm64';
  if (armSmoke) mkdirSync(join(cwd, 'browser-locks'));
  const lock = armSmoke ? 'browser-locks/linux-arm64.json' : 'browsers.lock.json';
  writeFileSync(join(cwd, lock), JSON.stringify({builds: {
    'chromium-full': {version: 'test-full'}, 'chromium-headless': {version: 'test-headless'},
    camoufox: {version: 'test-stealth'},
  }}));
  writeFileSync(join(cwd, 'dist/adapters/plain-json.js'),
    'export * from ' + JSON.stringify(pathToFileURL(resolve('dist/adapters/plain-json.js')).href));
  writeFileSync(join(cwd, 'tests/fixture.mjs'),
    'export {fixture} from "../dist/index.js"; export const source = x => x;');
  const tmp = join(cwd, 'tmp');
  if (fault !== 'temp-error') mkdirSync(tmp);
  const result = spawnSync(process.execPath, args, {cwd, encoding: 'utf8', timeout: 15000,
    env: {...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      COLLECTOR_TEST_BROWSER_MANIFEST: 'simulated', TEST_WORKLOAD: fault,
      TEST_WORKLOAD_CONTROL: JSON.stringify(control)}});
  assert.ifError(result.error);
  const rows = result.stdout ? result.stdout.trimEnd().split('\n').map(JSON.parse) : [];
  if (!flags && !['temp-error', 'open-error'].includes(fault)) assert.equal(rows[0]?.type, 'start', result.stderr);
  const log = join(cwd, 'lifecycle');
  const lifecycle = existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : [];
  return {...result, rows, lifecycle, leftovers: existsSync(tmp) ? readdirSync(tmp) : []};
}

function accounting(name, control, reason) {
  test('A29 run accounting / ' + name, t => {
    const result = workload(t, 'accounting', {control});
    assert.deepEqual(result.lifecycle, ['open', 'close']);
    assert.deepEqual(result.leftovers, []);
    if (reason) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, reason);
      // A bad round must never be counted, including on a later iteration.
      assert.deepEqual(result.rows.map(r => r.type), ['start', ...Array((control.round ?? 1) - 1).fill('round')]);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.rows.at(-1).type, 'end');
      assert.equal(result.rows.at(-1).rounds, control.round > 1 ? 18 : 1);
    }
  });
}

const old = {version: 's54.1'};
const priorBuild = {http: old, browser: old, stealth: old};
accounting('current package', {});
accounting('matching prior package', {...priorBuild, pkg: '0.1.0-s54.1'});
accounting('all adapters stale', priorBuild, /Unexpected workload adapter version/);
accounting('changed package', {pkg: '0.1.0-s54.1'}, /Unexpected workload adapter version/);
for (const mode of ['http', 'browser', 'stealth']) {
  accounting(mode + ' stale', {[mode]: old}, /Unexpected workload adapter version/);
  for (const elapsed of [999, 1000, 1001]) {
    accounting(mode + ' elapsed ' + elapsed, {[mode]: {elapsed, attempts: [100, 200, 300, 400]}},
      elapsed < 1000 && /Workload attempts exceed run time/);
  }
  // The clock is 350000.5 ms. The budget rounds up and the workload rounds down.
  for (const elapsed of [350000, 350001, 350002]) {
    accounting(mode + ' ceiling ' + elapsed, {extraNs: 500000, [mode]: {elapsed}},
      elapsed > 350001 && /Workload run exceeds round time/);
  }
  for (const elapsed of [479999, 480000, 480001]) {
    accounting(mode + ' budget ' + elapsed, {extraNs: 150000000000, [mode]: {elapsed}},
      elapsed > 480000 && /Workload run exceeds its time budget/);
  }
}
accounting('stale after first round', {round: 2, browser: old}, /Unexpected workload adapter version/);
accounting('overrun after first round', {round: 2, http: {elapsed: 350002}}, /Workload run exceeds round time/);
accounting('zero length attempts', {stealth: {elapsed: 0, attempts: [0, 0, 0, 0]}});
for (const round of [1, 2, 16]) {
  // Run budgets overlap. Only the twelve attempt durations add up to 350000 ms.
  for (const delta of [-1, 0, 1]) {
    accounting('serial ' + round + ' delta ' + delta, {
      round, extraNs: 999999,
      http: {elapsed: 300000, attempts: [25000, 25000, 25000, 25000]},
      browser: {elapsed: 300000, attempts: [37500, 37500, 37500, 37500]},
      stealth: {elapsed: 300000, attempts: [25000, 25000, 25000, 25000 + delta]},
    }, delta > 0 && /Serial attempts exceed round time/);
  }
}

for (const edge of [16, 17, 19]) {
  for (const delta of [-500001, -500000, -1, 0, 1, 499999, 500000, 999999]) {
    test('A29 stop clock / round ' + edge + ' / ' + delta + ' ns', t => {
      const result = workload(t, 'clock:' + edge + ':' + delta);
      assert.equal(result.status, 0, result.stderr);
      const expected = edge + Number(edge * 12 < 200 || delta < 0);
      assert.equal(result.rows.at(-1).rounds, expected);
      assert.equal(result.rows.at(-1).pages, expected * 12);
      assert.equal(result.rows[edge].elapsed_ms, delta < 0 ? 7199999 : 7200000);
      assert.equal(result.rows.at(-2).elapsed_ms, edge === expected ? 7200000 : 7201000);
      assert.deepEqual(result.leftovers, []);
    });
  }
}
test('A29 stop clock / cleanup fraction', t => {
  const result = workload(t, 'end-fraction');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows.at(-1).elapsed_ms, result.rows[1].elapsed_ms + 1);
});
for (const flags of [['--smok'], ['--smoke', '--smoke'], ['--smoke', 'extra'], ['extra', '--smoke']]) {
  test('A29 workload lifecycle / invalid ' + flags.join(' '), t => {
    const result = workload(t, 'valid', {flags});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.deepEqual(result.lifecycle, []);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.leftovers, []);
  });
}
for (const [fault, lifecycle, types, error] of [
  ['valid', ['open', 'close'], ['start', 'round', 'end']],
  ['temp-error', [], [], /ENOENT/],
  ['open-error', ['open'], [], /fixture open failed/],
  ['collect-error', ['open', 'close'], ['start'], /collection failed/],
  ['close-error', ['open', 'close'], ['start', 'round'], /fixture close failed/],
  ['collect-error-close-error', ['open', 'close'], ['start'], /fixture close failed/],
]) {
  test('A29 workload lifecycle / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    if (error) assert.match(result.stderr, error);
    if (fault === 'collect-error-close-error') assert.match(result.stderr, /collection failed/);
    assert.deepEqual(result.rows.map(row => row.type), types);
    assert.deepEqual(result.lifecycle, lifecycle);
    assert.deepEqual(result.leftovers, []);
  });
}

test('A29 HTTP fixture / listen error', async t => {
  const failure = new Error('listen failed');
  t.mock.method(Server.prototype, 'listen', function () {
    process.nextTick(() => this.emit('error', failure));
    return this;
  });
  await assert.rejects(fixture, error => error === failure);
});
test('A29 HTTP fixture / close error', async t => {
  const site = await fixture();
  const close = Server.prototype.close;
  const failure = new Error('close failed');
  t.mock.method(Server.prototype, 'close', function (done) {
    return close.call(this, () => done(failure));
  });
  await assert.rejects(site.close, error => error === failure);
});
test('A29 fixture contract / observed methods', async t => {
  const site = await fixture();
  t.after(() => site.close());
  for (const method of ['GET', 'HEAD', 'POST']) {
    const response = await fetch(site.base + '/ok', {method});
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.deepEqual(site.hits.map(hit => hit.method), ['GET', 'HEAD', 'POST']);
});
for (const fault of ['job-order', 'icon-head']) {
  test('A29 fixture contract / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.rows.at(-1).pages, 12);
  });
}
for (const fault of ['wrong-hash', 'source-version', 'source-adapter', 'limits-drift', 'request-drift',
  'post-http', 'post-browser', 'post-stealth', 'head-http', 'head-browser', 'head-stealth', 'extra-http',
  'warning', 'attempt-deferred', 'page-depth', 'page-discovery', 'page-evidence', 'extra-payload',
  'summary-state', 'summary-coverage', 'summary-stop', 'summary-paused', 'summary-deferred',
  'summary-errors', 'summary-discovery']) {
  test('A29 fixture contract / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, 1);
    assert.deepEqual(result.rows.map(r => r.type), ['start']);
    assert.match(result.stderr, /AssertionError/);
  });
}

test('A29 journal field order is irrelevant', t => {
  const result = workload(t, 'valid');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows.at(-1).pages, 12);
});
test('A29 page linkage / reversed seed order', t => {
  const result = workload(t, 'reverse');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows.at(-1).pages, 12);
});
for (const fault of ['favicon', 'subresources', 'hit-order', 'headless']) {
  test('A29 fixture evidence / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.rows.at(-1).pages, 12);
    if (fault === 'subresources') {
      for (const mode of ['browser', 'stealth']) {
        const run = requests => workload(t, fault, {control: {[mode]: {requests}}});
        assert.equal(run(800).status, 0);
        const excess = run(801);
        assert.equal(excess.status, 1);
        assert.match(excess.stderr, /Browser request budget/);
        assert.deepEqual(excess.rows.map(r => r.type), ['start']);
      }
    }
  });
}
for (const fault of ['no-hits', 'missing-http', 'missing-browser', 'missing-stealth', 'extra-hit', 'replacement',
  'wrong-query', 'wrong-mode', 'old-hit', 'reused-run', 'versions', 'version-http', 'version-browser',
  'version-stealth', 'null-version', 'underreported-http', 'underreported-browser', 'underreported-stealth']) {
  test('A29 fixture evidence / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, 1);
    const second = fault === 'reused-run' || fault === 'old-hit';
    assert.deepEqual(result.rows.map(r => r.type), second ? ['start', 'round'] : ['start']);
    assert.match(result.stderr, /AssertionError/);
  });
}
for (const fault of ['start-source', 'foreign-request', 'record-source', 'record-run', 'record-key', 'page-missing',
  'page-repeat', 'page-backend', 'page-failed', 'page-count', 'page-id', 'page-url', 'page-final',
  'summary-run', 'summary-seq', 'failed-count']) {
  test('A29 page linkage / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, 1);
    assert.deepEqual(result.rows.map(r => r.type), ['start']);
    assert.match(result.stderr, /AssertionError/);
  });
}
test('A29 clock crossing during output requires another complete round', t => {
  const result = workload(t, 'threshold');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows[17].elapsed_ms, 7199999);
  assert.equal(result.rows.at(-2).elapsed_ms, 7201000);
  assert.equal(result.rows.at(-1).rounds, 18);
  assert.equal(result.rows.at(-1).pages, 216);
});
for (const fault of ['backend', 'repeat', 'unpaired', 'summary', 'run', 'events', 'duplicate', 'encoding', 'newline']) {
  test('A29 workload rejects inconsistent round / ' + fault, t => {
    const result = workload(t, fault);
    assert.equal(result.status, 1);
    assert.deepEqual(result.rows.map(r => r.type), ['start']);
    assert.match(result.stderr, /AssertionError|Duplicate JSON member|encoded data/);
  });
}

const fingerprint = `
import ast, hashlib, json
from pathlib import Path
src=Path('scripts/observe-stability.py').read_bytes()
tree=ast.parse(src)
tree.body=[f for f in tree.body if isinstance(f,ast.FunctionDef) and f.name=='digest']
exec(compile(tree,'writer','exec'))
print(digest())`;
function inputs(cwd) {
  const result = spawnSync(python, ['-c', fingerprint], {cwd, encoding: 'utf8', timeout: 15000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const archive = readFileSync('docs/evidence/s57-stability.ndjson', 'utf8');
function inputCopy(t) {
  const cwd = temp(t);
  for (const dir of ['src', 'scripts', 'tests', 'dist']) mkdirSync(join(cwd, dir));
  for (const file of [...verifierInputs, 'package-lock.json', 'browsers.lock.json', 'tsconfig.json',
    'scripts/observe-stability.py', 'scripts/stability.mjs', 'tests/fixture.mjs'])
    copyFileSync(file, join(cwd, file));
  const helper = 'scripts/fixture_workload.py';
  if (existsSync(helper)) copyFileSync(helper, join(cwd, helper));
  writeFileSync(join(cwd, 'dist/entry.js'), 'export {};');
  return cwd;
}

for (const file of verifierInputs) {
  test('A29 verifier input / ' + file, t => {
    const cwd = inputCopy(t);
    writeFileSync(join(cwd, 'src/entry.ts'), 'export {};');
    const rows = archive.trimEnd().split('\n').map(JSON.parse);
    rows[0].inputs = inputs(cwd);
    const saved = process.cwd();
    try {
      process.chdir(cwd);
      assert.equal(verify(rows).structural_checks, 'PASS');
      writeFileSync(file, readFileSync(file, 'utf8') + '\n');
      assert.throws(() => verify(rows), /input mismatch/);
      assert.notEqual(inputs(cwd), rows[0].inputs);
      rmSync(file);
      assert.throws(() => verify(rows));
    } finally { process.chdir(saved); }
  });
}

for (const paths of [['plain.ts'], ['核对.ts'], ['café.ts'], ['𐀀.ts', 'Ａ.ts']]) {
  test('A29 Python and Node input fingerprints agree / ' + paths.join(' + '), t => {
    const cwd = inputCopy(t);
    for (const name of paths) writeFileSync(join(cwd, 'src', name), 'export {};');
    const rows = archive.trimEnd().split('\n').map(JSON.parse);
    rows[0].inputs = inputs(cwd);
    const saved = process.cwd();
    try {
      process.chdir(cwd);
      assert.equal(verify(rows).structural_checks, 'PASS');
      const helper = 'scripts/fixture_workload.py', original = readFileSync(helper);
      writeFileSync(helper, '# changed reader\n');
      assert.throws(() => verify(rows), /input mismatch/);
      rmSync(helper);
      assert.throws(() => verify(rows), /input mismatch/);
      writeFileSync(helper, original);
      assert.equal(verify(rows).structural_checks, 'PASS');
      writeFileSync(join(cwd, 'src', paths[0]), 'export const changed = true;');
      assert.throws(() => verify(rows), /input mismatch/);
    } finally { process.chdir(saved); }
  });
}

test('A29 no later round is needed to prove the last row is missing', () => {
  const rows = archive.trimEnd().split('\n').map(JSON.parse);
  rows[0].inputs = inputs(process.cwd());
  const index = rows.findIndex(row => row.type === 'start');
  // Earlier windows bound startup to 2.174 s. By 7413 s the workload has
  // already emitted its final round and end, even if process exit is slow.
  rows.splice(index, 0, {...rows[index - 1], elapsed_s: 7413, rounds_completed: 35});
  rows.at(-1).samples += 120;
  rows.at(-1).elapsed_s = 7422.2;
  assert.equal(verify(rows).structural_checks, 'PASS');
  rows[index].rounds_completed--;
  assert.throws(() => verify(rows), assert.AssertionError);
});
