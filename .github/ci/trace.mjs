import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeText, sha } from './evidence.mjs';
import { decodeJson } from '../../scripts/install-browsers.mjs';
import policy from './pr21.json' with { type: 'json' };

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

const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());

function table(text, expected, header) {
  // Read the entire table. Filtering for a particular amount of padding
  // around an ID silently dropped duplicate and malformed Markdown rows.
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const width = header.length;
  const prefix = new RegExp('^\\|?\\s*' + expected[0][0] + '\\d');
  const matches = line => line.includes('|') && prefix.test(line);
  const start = lines.findIndex(matches);
  assert.ok(start >= 2 &&
    cells(lines[start - 1]).length === width && cells(lines[start - 1]).every(c => /^:?-{3,}:?$/.test(c)),
    'Missing matrix header for ' + expected[0]);
  assert.deepEqual(cells(lines[start - 2]), header, 'Unexpected table header for ' + expected[0]);
  const end = start + expected.length;
  const rows = lines.slice(start, end).map(cells);
  assert.ok(!lines[end]?.includes('|') && !lines.slice(end).some(matches), 'Extra matrix row for ' + expected[0]);
  assert.ok(rows.every(row => row.length === width && row.every(Boolean)), 'Invalid matrix columns for ' + expected[0]);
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

// Bind the reviewed v0.1 criteria, implementation paths, prerequisites and
// named tests, independently of Markdown padding and source file revisions.
const reviewedMappingSha256 = '96f17c5c75f1fcbad05e99b865aececf6c882ba1b31628bb8bc94cd6ec09a0d4';

// A07 and A19 explicitly refer to sections outside their rows. Section 13
// also specifies the A29 measurements, platforms and minimum evidence.
const reviewedSections = [
  ['### 6.4 ', '## 7. ', 'b1c5e045a7ac6a2ec42849543caf46139fc7a36e3aa4e98d67212c470e3cbc75'],
  ['## 9. ', '## 10. ', 'a5fb969da4fe44210bdb1b12095e3e8914e9f63b2e930f9e97fc82889087558f'],
  ['## 13. ', '## 14. ', '5df93f7ce36b8bab23dea73d124b23d28dd3afbafb09f9d208f4f53990aa4dca'],
];

function checkSections(requirements) {
  const lines = requirements.split(/\r?\n/);
  for (const [start, end, expected] of reviewedSections) {
    const locate = prefix => {
      const matches = lines.flatMap((line, i) => line.trimStart().startsWith(prefix) ? [i] : []);
      assert.equal(matches.length, 1, 'Missing or duplicate reviewed section ' + prefix);
      return matches[0];
    };
    const block = lines.slice(locate(start), locate(end))
      .map(line => line.includes('|') ? cells(line) : line.trimEnd());
    assert.equal(sha(JSON.stringify(block)), expected, 'Changed reviewed section ' + start);
  }
}

// These historical entry points include adjacent regressions for RF4 gaps.
// They cannot replace the current named tests in acceptance.json.
function checkRegressionLinks(reverse, read) {
  const entries = cases.map(id => reverse[id][3]);
  assert.equal(sha(JSON.stringify(entries)), '8cc63c62e3a0eb20ab0f03b18a57ca37327bcf2fdb40496e5496207546746095',
    'Review changes to historical regression links');
  const files = new Set();
  for (const entry of entries) for (const link of entry.split('、')) {
    const file = link.match(/^\[[^\]]+\]\(\.\.\/(tests\/[a-z0-9/-]+\.test\.mjs)\)$/)?.[1];
    assert.ok(file, 'Invalid regression link');
    files.add(file);
  }
  for (const file of files) assert.ok(read(file).trim(), 'Empty regression file ' + file);
}

function mappingDigest(functions, acceptance) {
  return sha(JSON.stringify([
    features.map(id => {
      const { name, requirement, implementation } = functions[id];
      return [id, name, requirement, implementation];
    }),
    cases.map(id => {
      const { related, criterion, checks, tests } = acceptance[id];
      return [id, related, criterion, checks, Object.keys(tests).sort().map(file => [file, tests[file]])];
    }),
  ]));
}

function sourceLinks(read = path => decodeText(readFileSync(path))) {
  // Parse fresh objects so that editing a returned trace cannot edit policy.
  const anchors = decodeJson(Buffer.from(read('.github/ci/acceptance.json')), 'acceptance', false);
  const requirements = read('docs/requirements-v0.1.md');
  const matrix = read('docs/v01-matrix.md');
  const source = table(requirements, features, ['编号', '功能', '第一版范围']);
  const target = table(requirements, cases, ['编号', '关联功能', '验收场景与通过条件']);
  const code = table(matrix, features, ['需求', '主要实现', '关联验收', '基线复核重点']);
  const reverse = table(matrix, cases, ['编号', '功能', '判据', '回归入口', '已有证据或缺口']);
  const functions = {}, acceptance = {};
  assert.deepEqual(Object.keys(anchors), cases);
  for (const id of cases) {
    const [key, links, criterion] = target[id];
    assert.equal(key, id);
    assert.ok(criterion);
    assert.deepEqual(reverse[id].slice(0, 3), target[id], 'Inconsistent acceptance criterion for ' + id);
    const related = links.split(',');
    assert.ok(related.every(name => features.includes(name)) && new Set(related).size === related.length);
    assert.deepEqual(Object.keys(anchors[id]).sort(), ['checks', 'tests'], 'Unexpected evidence fields for ' + id);
    const { tests, checks } = anchors[id];
    assert.ok(Object.keys(tests).length && new Set(checks).size === checks.length && checks.includes('core'));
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
  assert.equal(mappingDigest(functions, acceptance), reviewedMappingSha256,
    'Review changes to the v0.1 reviewed mapping before updating its digest');
  checkSections(requirements);
  checkRegressionLinks(reverse, read);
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

// Diagnostics must also work without a core trace or a usable checkout.
const auditChecks = decodeJson(readFileSync(new URL('./acceptance.json', import.meta.url)), 'acceptance', false).A28.checks;

export function a28Status(checks) {
  const states = new Map(checks.map(row => [row.id, row.status]));
  // Preserve the audit's own outcome if it did not finish successfully.
  // A measured pass also needs the final checkout check and all test anchors.
  const prerequisite = status([...auditChecks, 'inputs'], id => states.get(id));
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
    acceptance[id] = id === 'A28' ? a28Status(checks) : status(source.acceptance[id].checks, k => states.get(k));
  }
  for (const id of features) functions[id] = status(source.functions[id].related, k => acceptance[k]);
  return { functions, acceptance };
}
