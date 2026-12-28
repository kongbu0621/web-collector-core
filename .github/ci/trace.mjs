import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };

// Every result from the reviewed core run, including repeated names, suite
// type and nesting. Remove only shard-dependent TAP ordinals and timings.
export function labels(rows) {
  return rows.map(([line, type]) => [line.replace(/^( *)ok [0-9]+ - /, '$1'), type]);
}
export function digest(index) {
  const files = [...index.keys()].sort();
  return sha(JSON.stringify(files.map(file => [file, sha(JSON.stringify(index.get(file)))])));
}

const ids = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + String(i + 1).padStart(2, '0'));
const features = ids('F', 20), cases = ids('A', 30);

function table(text, expected, width) {
  // Read the entire table. Filtering for a particular amount of padding
  // around an ID silently dropped duplicate and malformed Markdown rows.
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const cells = line => line.replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const prefix = new RegExp('^\\|?\\s*' + expected[0][0] + '\\d');
  const matches = line => line.includes('|') && prefix.test(line);
  const start = lines.findIndex(matches);
  assert.ok(start >= 2 && cells(lines[start - 2]).length === width &&
    cells(lines[start - 1]).length === width && cells(lines[start - 1]).every(c => /^:?-{3,}:?$/.test(c)),
    'Missing matrix header for ' + expected[0]);
  const end = start + expected.length;
  const rows = lines.slice(start, end).map(cells);
  assert.ok(!lines[end]?.includes('|') && !lines.slice(end).some(matches), 'Extra matrix row for ' + expected[0]);
  assert.ok(rows.every(row => row.length === width && row.every(Boolean)), 'Invalid matrix columns for ' + expected[0]);
  assert.deepEqual(rows.map(row => row[0].slice(0, 3)), expected, 'Missing, duplicate or unordered matrix ID');
  return Object.fromEntries(rows.map(row => [row[0].slice(0, 3), row]));
}

export function trace(index) {
  const coreSha256 = digest(index);
  assert.equal(coreSha256, 'f277812a4bbe2bfdb1396bd53a50877f80e939fe810d31f96980f565b124d36f',
    'Review per-file test names and counts against the previous accepted archive');
  return { coreSha256, ...link(index) };
}

export function link(index, read = path => readFileSync(path, 'utf8')) {
  const requirements = read('docs/requirements-v0.1.md');
  const matrix = read('docs/v01-matrix.md');
  const source = table(requirements, features, 3), target = table(requirements, cases, 3);
  const code = table(matrix, features, 4), reverse = table(matrix, cases, 5);
  const functions = {}, acceptance = {};
  assert.deepEqual(Object.keys(anchors), cases);
  for (const id of cases) {
    const [key, links, criterion] = target[id];
    assert.equal(key, id);
    assert.ok(criterion);
    assert.deepEqual(reverse[id].slice(0, 3), target[id], 'Inconsistent acceptance criterion for ' + id);
    const related = links.split(',');
    assert.ok(related.every(name => features.includes(name)) && new Set(related).size === related.length);
    const { tests, checks } = anchors[id];
    assert.ok(Object.keys(tests).length && new Set(checks).size === checks.length && checks.includes('core'));
    for (const [file, required] of Object.entries(tests)) {
      const browser = file.startsWith('tests/browser/');
      if (browser) assert.ok(checks.includes('browsers'));
      const names = browser ? policy.browserFiles[file]
        : index.get(file)?.filter(([, type]) => type === 'test').map(([name]) => name);
      assert.ok(names && required.length && new Set(required).size === required.length, file);
      for (const name of required) assert.ok(names.includes(name), id + ' missing test in ' + file + ' ' + name);
    }
    acceptance[id] = { related, criterion, tests, checks };
  }
  for (const id of features) {
    const [key, name, requirement] = source[id];
    assert.equal(key, id);
    assert.equal(code[id][0], id + ' ' + name);
    const implementation = code[id][1].match(/^\[([a-z0-9/-]+)\]\(\.\.\/(src\/\1\.ts)\)$/)?.[2];
    assert.ok(requirement && implementation);
    const related = cases.filter(item => acceptance[item].related.includes(id));
    assert.ok(related.length);
    assert.deepEqual(code[id][2].split('、'), related, 'Inconsistent links for ' + id);
    const body = read(implementation);
    assert.ok(body.trim(), 'Empty implementation for ' + id);
    functions[id] = { name, requirement, implementation, sha256: sha(body), related };
  }
  return { requirementsSha256: sha(requirements), matrixSha256: sha(matrix), functions, acceptance };
}

export function complete(matrix) {
  return [[features, matrix?.functions], [cases, matrix?.acceptance]].every(([ids, rows]) =>
    Object.keys(rows ?? {}).length === ids.length && ids.every(id => rows[id] === 'PASS'));
}

export function coverage(proof, checks, releaseChecks) {
  const states = new Map(checks.map(row => [row.id, row.status]));
  assert.equal(states.size, checks.length);
  for (const [id, start] of [['A07', 'A07 '], ['A29', 'A29 '], ['archives', 'Consumer dependencies matched ']]) {
    const matches = releaseChecks.filter(row => row.id.startsWith(start));
    assert.equal(matches.length, 1);
    states.set(id, matches[0].status);
  }
  function status(keys, get) {
    const results = keys.map(key => get(key));
    assert.ok(results.length && results.every(s => ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(s)));
    return ['FAIL', 'BLOCKED', 'NOT_RUN', 'PASS'].find(s => results.includes(s));
  }
  const acceptance = {}, functions = {};
  for (const id of cases) {
    assert.deepEqual(proof.acceptance[id].checks, anchors[id].checks, 'Changed prerequisites for ' + id);
    acceptance[id] = status(anchors[id].checks, k => states.get(k));
  }
  // A failed prerequisite cannot have measured a skipped network workload.
  if (states.get('network') === 'NOT_RUN') acceptance.A28 = 'NOT_RUN';
  for (const id of features) {
    const related = cases.filter(item => proof.acceptance[item].related.includes(id));
    assert.deepEqual(proof.functions[id].related, related, 'Changed links for ' + id);
    functions[id] = status(related, k => acceptance[k]);
  }
  return { functions, acceptance };
}
