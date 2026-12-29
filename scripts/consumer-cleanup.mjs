// These two Linux package fixtures are deliberately absent from the retained
// history. Inventory both before either deletion, while their files still exist.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkRun } from './cli-delivery.mjs';
import { dataDigest } from './consumer-lifecycle.mjs';
import { decodeJson } from './install-browsers.mjs';

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const directory = path => {
  assert.ok(stat(path)?.isDirectory(), 'Missing cleanup directory');
  return readdirSync(path).sort();
};

function inventory(data, paths) {
  let bytes = 0, files = 0;
  function visit(path) {
    for (const name of directory(path)) {
      const child = join(path, name), info = lstatSync(child);
      if (info.isDirectory()) visit(child);
      else {
        assert.ok(info.isFile(), 'Unexpected cleanup input');
        bytes += info.size;
        files++;
      }
    }
  }
  for (const path of paths) visit(join(data, path));
  return { bytes, files };
}

export function cleanupVerifier(data, deliveries, exported, retained) {
  const runs = directory(join(data, 'runs'));
  const outputs = directory(join(data, 'exports'));
  assert.equal(deliveries.length, 2);
  const tasks = [...deliveries, ...retained].map(events => {
    const { id, summary } = checkRun(events);
    return { run_id: id, source_id: events[0].data.source_id, snapshot_seq: summary.seq };
  });
  assert.ok(isDeepStrictEqual(runs, tasks.map(t => t.run_id).sort()), 'Cleanup run inventory differs');
  assert.ok(isDeepStrictEqual(outputs, [deliveries[1][0].run_id]) &&
    isDeepStrictEqual(directory(join(data, 'exports', outputs[0])), [...exported.keys()].sort()), 'Cleanup export inventory differs');
  for (const [name, digest] of exported) {
    const file = join(data, 'exports', outputs[0], name);
    assert.ok(stat(file)?.isFile() && createHash('sha256').update(readFileSync(file)).digest('hex') === digest,
      'Export changed before cleanup');
  }
  const paths = id => ['runs/' + id, ...(outputs.includes(id) ? ['exports/' + id] : [])];
  const inputs = tasks.map(task => ({ ...task, ...inventory(data, paths(task.run_id)) }));
  const targets = inputs.slice(0, deliveries.length);
  const digests = new Map(runs.flatMap(paths).map(path => [path, dataDigest(join(data, path))]));
  const lock = join(data, 'maintenance.sqlite');
  assert.ok(stat(lock)?.isFile(), 'Missing maintenance file');
  const lockBytes = readFileSync(lock);
  const saved = new Map(), operations = new Set();
  let checkpoint = dataDigest(data), previewed = false;

  function unchanged() {
    assert.ok(dataDigest(data) === checkpoint, 'Read-only cleanup check changed data');
  }

  // The default preview of these just-completed fixtures must protect every run.
  function preview(result) {
    unchanged();
    assert.ok(result.execution_supported && result.scan_complete && result.retain_days === 7 &&
      result.entries.length === runs.length + 1 && isDeepStrictEqual(result.totals,
        { candidates: 0, protected: runs.length + 1, estimated_reclaimable_bytes: 0 }), 'Cleanup preview totals differ');
    const entries = new Map(result.entries.map(row => [row.run_id, row]));
    const other = entries.get(null);
    assert.ok(other?.decision === 'protected' && other.reason === 'out_of_scope' &&
      isDeepStrictEqual(other.paths, ['maintenance.sqlite']), 'Cleanup preview scope differs');
    for (const input of inputs) {
      const row = entries.get(input.run_id);
      assert.ok(row?.decision === 'protected' && row.reason === 'not_expired' &&
        row.lifecycle_state === 'completed' && row.local_retain_days === 7 && row.source_max_days === null &&
        Date.parse(row.eligible_after) > Date.parse(result.generated_at) &&
        isDeepStrictEqual(row.paths, paths(input.run_id)) &&
        Object.entries(input).every(([key, value]) => row[key] === value), 'Cleanup preview task differs');
    }
    previewed = true;
  }

  // A subsequent cleanup may remove a protected task, erasing the evidence of
  // an earlier change. Check its files before the next operation can start.
  function checkProtected(deleted) {
    assert.ok(isDeepStrictEqual(directory(data), ['cleanup', 'exports', 'maintenance.sqlite', 'runs']) &&
      stat(lock)?.isFile() && readFileSync(lock).equals(lockBytes), 'Protected cleanup scope changed');
    const kept = id => id !== deleted && !saved.has(id);
    for (const [root, ids] of [['runs', runs], ['exports', outputs]]) {
      const remaining = ids.filter(kept);
      assert.ok(isDeepStrictEqual(directory(join(data, root)), remaining), 'Protected cleanup inventory differs');
      for (const id of remaining)
        assert.ok(dataDigest(join(data, root, id)) === digests.get(root + '/' + id), 'Protected cleanup data changed');
    }
  }

  function read(id) {
    for (const root of ['runs', 'exports'])
      assert.ok(!stat(join(data, root, id)), 'Cleaned data still present');
    const dir = join(data, 'cleanup', id);
    assert.ok(isDeepStrictEqual(directory(dir), ['receipt.json']), 'Unexpected cleanup residue');
    const file = join(dir, 'receipt.json');
    assert.ok(stat(file)?.isFile(), 'Missing cleanup receipt');
    return readFileSync(file);
  }

  function verify() {
    const ids = directory(join(data, 'cleanup'));
    assert.ok(isDeepStrictEqual(ids, [...saved.keys()].sort()), 'Cleanup inventory differs');
    for (const [id, bytes] of saved)
      assert.ok(read(id).equals(bytes), 'Cleanup receipt changed');
  }

  // Compare the installed SDK's schema-checked result with the original inputs.
  function applied(result) {
    assert.ok(previewed && saved.size < targets.length, 'Unexpected cleanup execution');
    const target = targets[saved.size];
    const { run_id, bytes, files } = target;
    assert.ok(!saved.has(run_id) && result.status === 'completed' && result.scan_complete, 'Incomplete cleanup');
    const protectedEntry = (run_id, paths, reason) =>
      ({ run_id, paths, reason, outcome: 'protected', receipt_path: null, bytes: 0, files: 0 });
    const expected = [protectedEntry(null, ['maintenance.sqlite'], 'out_of_scope')];
    for (const id of runs) {
      if (id === run_id) expected.push({ run_id, paths: paths(id), outcome: 'deleted', reason: 'expired',
        receipt_path: 'cleanup/' + id + '/receipt.json', bytes, files });
      else expected.push(protectedEntry(id, saved.has(id) ? ['cleanup/' + id] : paths(id), 'not_selected'));
    }
    assert.ok(result.entries.length === expected.length &&
      expected.every(row => result.entries.some(actual => isDeepStrictEqual(actual, row))), 'Cleanup entries differ');
    assert.ok(isDeepStrictEqual(result.totals, { deleted_runs: 1, protected: expected.length - 1,
      pending: 0, failed: 0, deleted_bytes: bytes, deleted_files: files }), 'Cleanup totals differ');

    const raw = read(run_id);
    const receipt = decodeJson(raw, 'cleanup receipt', false);
    const { operation_id, created_at, finished_at } = receipt;
    assert.ok(typeof operation_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operation_id)
      && !operations.has(operation_id), 'Invalid cleanup operation');
    for (const time of [created_at, finished_at])
      assert.ok(typeof time === 'string' && Number.isFinite(Date.parse(time)) &&
        new Date(time).toISOString() === time, 'Invalid cleanup timestamp');
    assert.ok(isDeepStrictEqual(receipt, { schema_version: '1', ...target, operation_id,
      state: 'completed', created_at, finished_at, items: [] }), 'Cleanup receipt differs');
    checkProtected(run_id);
    operations.add(operation_id);
    saved.set(run_id, raw);
    verify();
    checkpoint = dataDigest(data);
  }

  return { preview, unchanged, applied, reinstalled() {
    assert.equal(saved.size, targets.length, 'Missing cleanup result');
    verify();
  } };
}
