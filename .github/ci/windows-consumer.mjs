import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkJournal, checkRun, jsonLines } from '../../scripts/cli-delivery.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import { sha } from './evidence.mjs';

// Keep an independent reference from the live collection. Object key order
// can differ between JSON projections, but event and record order must match.
export function nativeRun({ mode, operation }, events) {
  const serialized = JSON.stringify([mode, operation, events], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return { id: events.at(-1).data.run_id, digest: sha(serialized) };
}

function inspect(data, id, launcher) {
  const options = { cwd: dirname(data), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 };
  const args = ['inspect', '--run-id', id, '--data-dir', data];
  const entry = 'node_modules/.bin/web-collector';
  if (launcher === 'powershell') {
    return execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', entry + '.ps1', ...args], options);
  }
  if (launcher === 'sh') {
    // Use the shell and utilities from Git for Windows, independent of WSL.
    const tools = join(process.env.ProgramFiles, 'Git', 'usr', 'bin');
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
    env.PATH = tools + ';' + process.env.PATH;
    return execFileSync(join(tools, 'sh.exe'), [entry, ...args], { ...options, env });
  }
  assert.equal(launcher, 'cmd');
  // Only a validated UUID enters this fixed command. Resolve the npm shim
  // relative to the disposable application, even with spaces in its path.
  return execFileSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'), [
    '/d', '/v:off', '/s', '/c',
    'node_modules\\.bin\\web-collector.cmd inspect --run-id ' + id + ' --data-dir "%CD%\\采集 data"',
  ], { ...options, windowsVerbatimArguments: true });
}

export function checkWindowsHistory(data, history, rows, read = inspect) {
  const runs = join(data, 'runs');
  const ids = history.map(item => item?.id);
  const inspected = { cmd: 0, powershell: 0, sh: 0 };
  assert.ok(rows.length > 0 && ids.length === rows.length && new Set(ids).size === rows.length);
  assert.ok(ids.every(id => typeof id === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)), 'Invalid native run ID');
  assert.ok(isDeepStrictEqual(ids.toSorted(), readdirSync(runs).sort()), 'Native run inventory differs');
  for (const [i, id] of ids.entries()) {
    let stage = 'journal';
    // Do not include command output, paths or fixture state in CI diagnostics.
    try {
      const dir = join(runs, id);
      assert.ok(lstatSync(dir).isDirectory());
      for (const name of ['events.jsonl', 'records.jsonl', 'state.json', 'run.sqlite'])
        assert.ok(lstatSync(join(dir, name)).isFile());
      const events = jsonLines(readFileSync(join(dir, 'events.jsonl')), 'events');
      const { summary, records } = checkRun(events);
      assert.ok(isDeepStrictEqual(nativeRun(rows[i], events), history[i]));
      assert.ok(summary.status === rows[i].status && records.length === rows[i].records);
      assert.ok(isDeepStrictEqual(jsonLines(readFileSync(join(dir, 'records.jsonl')), 'records'), records));
      assert.ok(isDeepStrictEqual(decodeJson(readFileSync(join(dir, 'state.json')), 'state', false), summary));
      checkJournal(dir, events, records);
      for (stage of Object.keys(inspected)) {
        const result = decodeJson(read(data, id, stage), 'inspect', false);
        assert.ok(isDeepStrictEqual(result, summary));
        inspected[stage]++;
      }
    } catch {
      throw new Error('Windows ' + stage + ' failed to verify native run ' + (i + 1));
    }
  }
  return inspected;
}
