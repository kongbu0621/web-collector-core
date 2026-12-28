import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decodeJson } from '../../scripts/install-browsers.mjs';

function inspect(data, id) {
  // Only a validated UUID enters this fixed command. Resolve the npm shim
  // relative to the disposable application, even with spaces in its path.
  return execFileSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'), [
    '/d', '/v:off', '/s', '/c',
    'node_modules\\.bin\\web-collector.cmd inspect --run-id ' + id + ' --data-dir "%CD%\\采集 data"',
  ], { cwd: dirname(data), windowsVerbatimArguments: true, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
}

export function checkWindowsHistory(data, ids, rows, read = inspect) {
  const runs = join(data, 'runs');
  assert.ok(rows.length > 0 && ids.length === rows.length && new Set(ids).size === rows.length);
  assert.ok(ids.every(id => typeof id === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)), 'Invalid native run ID');
  assert.ok(isDeepStrictEqual(ids.toSorted(), readdirSync(runs).sort()), 'Native run inventory differs');
  for (const [i, id] of ids.entries()) {
    // Do not include command output, paths or fixture state in CI diagnostics.
    try {
      for (const name of ['events.jsonl', 'records.jsonl', 'state.json', 'run.sqlite'])
        assert.ok(lstatSync(join(runs, id, name)).isFile());
      const state = decodeJson(readFileSync(join(runs, id, 'state.json')), 'state', false);
      const result = decodeJson(read(data, id), 'inspect', false);
      assert.ok(state.run_id === id && state.status === rows[i].status && state.counts.records === rows[i].records &&
        isDeepStrictEqual(result, state));
    } catch {
      throw new Error('Installed Windows command failed to read native run ' + (i + 1));
    }
  }
  return ids.length;
}
