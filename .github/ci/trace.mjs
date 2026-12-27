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

function table(text, prefix, expected) {
  const rows = text.split(/\r?\n/).filter(line => line.startsWith('| ' + prefix) && /^\| [AF]\d\d\b/.test(line))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
  assert.deepEqual(rows.map(row => row[0].slice(0, 3)), expected, 'Missing, duplicate or unordered matrix ID');
  return Object.fromEntries(rows.map(row => [row[0].slice(0, 3), row]));
}

export const reviewedCoreSha256 = 'f277812a4bbe2bfdb1396bd53a50877f80e939fe810d31f96980f565b124d36f';

export function trace(index) {
  const coreSha256 = digest(index);
  assert.equal(coreSha256, reviewedCoreSha256,
    'Review per-file test names and counts against the previous accepted archive');
  return { coreSha256, ...link(index) };
}

export function link(index, read) {
  const proof = sourceLinks(read);
  for (const [id, { tests, checks }] of Object.entries(proof.acceptance)) {
    for (const [file, required] of Object.entries(tests)) {
      const browser = file.startsWith('tests/browser/');
      if (browser) assert.ok(checks.includes('browsers'));
      const names = browser ? policy.browserFiles[file]
        : index.get(file)?.filter(([, type]) => type === 'test').map(([name]) => name);
      assert.ok(names && required.length && new Set(required).size === required.length, file);
      for (const name of required) assert.ok(names.includes(name), id + ' missing test in ' + file + ' ' + name);
    }
  }
  return proof;
}

function sourceLinks(read = path => readFileSync(path, 'utf8')) {
  const requirements = read('docs/requirements-v0.1.md');
  const matrix = read('docs/v01-matrix.md');
  const source = table(requirements, 'F', features), target = table(requirements, 'A', cases);
  const code = table(matrix, 'F', features), reverse = table(matrix, 'A', cases);
  const functions = {}, acceptance = {};
  assert.deepEqual(Object.keys(anchors), cases);
  for (const id of cases) {
    const [key, links, criterion] = target[id];
    assert.equal(key, id);
    assert.ok(criterion);
    assert.equal(reverse[id][1], links);
    const related = links.split(',');
    assert.ok(related.every(name => features.includes(name)) && new Set(related).size === related.length);
    const { tests, checks } = anchors[id];
    assert.ok(Object.keys(tests).length && new Set(checks).size === checks.length && checks.includes('core'));
    acceptance[id] = { related, criterion, tests, checks };
  }
  for (const id of features) {
    const [key, name, requirement] = source[id];
    assert.equal(key, id);
    assert.equal(code[id][0], id + ' ' + name);
    const implementation = code[id][1].match(/^\[[^\]]+\]\(\.\.\/(src\/[a-z0-9/-]+\.ts)\)$/)?.[1];
    assert.ok(requirement && implementation);
    const related = cases.filter(item => acceptance[item].related.includes(id));
    assert.ok(related.length);
    assert.deepEqual(code[id][2].split('、'), related, 'Inconsistent links for ' + id);
    functions[id] = { name, requirement, implementation, sha256: sha(read(implementation)), related };
  }
  return { requirementsSha256: sha(requirements), matrixSha256: sha(matrix), functions, acceptance };
}

export function complete(matrix) {
  return [[features, matrix?.functions], [cases, matrix?.acceptance]].every(([ids, rows]) =>
    Object.keys(rows ?? {}).length === ids.length && ids.every(id => rows[id] === 'PASS'));
}

function status(keys, get) {
  const results = keys.map(key => get(key));
  assert.ok(results.length && results.every(s => ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(s)));
  return ['FAIL', 'BLOCKED', 'NOT_RUN', 'PASS'].find(s => results.includes(s));
}

export function a28Status(checks) {
  const states = new Map(checks.map(row => [row.id, row.status]));
  // Preserve the audit's own outcome if it did not finish successfully.
  // A measured pass also needs the final checkout check and all test anchors.
  const prerequisite = status([...anchors.A28.checks, 'inputs'], id => states.get(id));
  if (states.get('network') !== 'PASS') return states.get('network');
  return prerequisite === 'NOT_RUN' ? 'BLOCKED' : prerequisite;
}

export function coverage(proof, checks, releaseChecks) {
  // Both directions of a link can be edited together in a saved report.
  const source = sourceLinks();
  assert.deepEqual(proof, { coreSha256: reviewedCoreSha256, ...source }, 'Changed source trace');
  const states = new Map(checks.map(row => [row.id, row.status]));
  assert.equal(states.size, checks.length);
  for (const [id, start] of [['A07', 'A07 '], ['A29', 'A29 '], ['archives', 'Consumer dependencies matched ']]) {
    const matches = releaseChecks.filter(row => row.id.startsWith(start));
    assert.equal(matches.length, 1);
    states.set(id, matches[0].status);
  }
  const acceptance = {}, functions = {};
  for (const id of cases) {
    acceptance[id] = id === 'A28' ? a28Status(checks) : status(anchors[id].checks, k => states.get(k));
  }
  for (const id of features) functions[id] = status(source.functions[id].related, k => acceptance[k]);
  return { functions, acceptance };
}
