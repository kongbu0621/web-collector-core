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
// Markdown also treats a bare CR as a line break. Split before trimming
// cells so a break inside a header or a data row cannot disappear.
const lineEnding = /\r\n?|\n/;

const delimiter = row => row.every(cell => /^:?-{3,}:?$/.test(cell));
function cells(line) {
  const row = line.replace(/^ *\||\|[ \t]*$/g, '').split('|').map(cell => cell.trim());
  // Unicode whitespace can be harmless in data cells but breaks the
  // delimiter row. Do this before normalized cells enter a section digest.
  if (delimiter(row)) assert.match(line, /^[ \t|:-]+$/, 'Invalid matrix header or reviewed section delimiter');
  return row;
}

// Block tags interrupt a paragraph even when followed by text. A complete
// standalone tag can start an HTML block at a paragraph boundary as well.
const blockTags = new Set((
  'address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt ' +
  'fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li ' +
  'link main menu menuitem nav noframes ol optgroup option p param section source summary table tbody td tfoot ' +
  'th thead title tr track ul'
).split(' '));
const attribute = String.raw`[ \t]+[a-z_:][a-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?`;
const standaloneTag = new RegExp(
  String.raw`^ {0,3}<(?:/[a-z][a-z0-9-]*[ \t]*|[a-z][a-z0-9-]*(?:${attribute})*[ \t]*/?)>[ \t]*$`, 'i');

function paragraphBoundary(line) {
  return !line || /^[ \t]*$/.test(line) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
    /^ {0,3}(?:-([ \t]*-){2,}|_([ \t]*_){2,}|\*([ \t]*\*){2,})[ \t]*$/.test(line);
}

function htmlEnd(line, previous) {
  const raw = /^ {0,3}<(pre|script|style|textarea)(?:[ \t>]|$)/i.exec(line);
  if (raw) return new RegExp('</' + raw[1] + '>', 'i');
  if (/^ {0,3}<!--/.test(line)) return /-->/;
  if (/^ {0,3}<\?/.test(line)) return /\?>/;
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/;
  if (/^ {0,3}<![a-z]/i.test(line)) return />/;
  const tag = /^ {0,3}<\/?([a-z][a-z0-9-]*)(?=[ \t>]|\/>|$)/i.exec(line);
  if (tag && (blockTags.has(tag[1].toLowerCase()) ||
      (paragraphBoundary(previous) && standaloneTag.test(line)))) return /^[ \t]*$/;
}

// Only visible headings and tables can serve as review anchors. Keep line
// boundaries when skipping examples and block comments so that rows
// on opposite sides of a block cannot be stitched into one table.
function documentLines(text) {
  let close;
  return text.split(lineEnding).map((line, i, lines) => {
    if (close) {
      if (close.test(line)) close = undefined;
      return null;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      close = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}[ \\t]*$');
      return null;
    }
    const end = htmlEnd(line, lines[i - 1]);
    if (end) {
      if (!end.test(line)) close = end;
      return null;
    }
    // A tab or four spaces at the margin starts an indented example.
    // Preserve its position, including when it interrupts a table.
    return /^(?: {4}| {0,3}\t)/.test(line) ? null : line;
  });
}

// A plain line immediately after the last ID is another table row,
// even without pipes. Allow a blank line or a new Markdown block.
function endsTable(line) {
  return paragraphBoundary(line) || /^ {0,3}(?:>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/.test(line);
}

function table(raw, expected, header) {
  // Read the entire table. Filtering for a particular amount of padding
  // around an ID silently dropped duplicate and malformed Markdown rows.
  const lines = raw.map(line => line ?? '');
  const width = header.length;
  const prefix = new RegExp('^ *\\|?\\s*' + expected[0][0] + '\\d');
  const matches = line => line.includes('|') && prefix.test(line);
  const start = lines.findIndex(matches);
  const separator = start >= 2 ? cells(lines[start - 1]) : [];
  assert.ok(start >= 2 && lines[start - 2] && separator.length === width && delimiter(separator),
    'Missing matrix header for ' + expected[0]);
  assert.deepEqual(cells(lines[start - 2]), header, 'Unexpected table header for ' + expected[0]);
  const end = start + expected.length;
  const rows = lines.slice(start, end).map(cells);
  assert.ok(endsTable(lines[end]) && !lines.slice(end).some(matches), 'Extra matrix row for ' + expected[0]);
  assert.ok(rows.every(row => row.length === width && row.every(Boolean)), 'Invalid matrix columns for ' + expected[0]);
  assert.deepEqual(rows.map(row => row[0].slice(0, 3)), expected, 'Missing, duplicate or unordered matrix ID');
  return Object.fromEntries(rows.map(row => [row[0].slice(0, 3), row]));
}

export const reviewedCoreSha256 = '1714d41dcdde674b7ab529cc4ba436fa312b12f5dea36dedf1a628400afe5ae5';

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
const reviewedMappingSha256 = '725937a6ae55f4b23cf1906ce871e5b408694ca1cb5790038d52f8ac00bd9cde';

// A07 and A19 explicitly refer to sections outside their rows. Section 13
// also specifies the A29 measurements, platforms and minimum evidence.
const reviewedSections = [
  ['### 6.4 ', '## 7. ', 'b1c5e045a7ac6a2ec42849543caf46139fc7a36e3aa4e98d67212c470e3cbc75'],
  ['## 9. ', '## 10. ', 'a5fb969da4fe44210bdb1b12095e3e8914e9f63b2e930f9e97fc82889087558f'],
  ['## 13. ', '## 14. ', '5df93f7ce36b8bab23dea73d124b23d28dd3afbafb09f9d208f4f53990aa4dca'],
];

function checkSections(requirements, visible) {
  // Locate headings in the rendered document but hash the original section,
  // including any examples and comments within its boundaries.
  const lines = requirements.split(lineEnding);
  const headings = visible.map(line => {
    const match = line?.match(/^ {0,3}(#{2,3})[ \t]+(\d+\.\d*)(?=\s|$)/);
    return match && match[1] + ' ' + match[2];
  });
  for (const [start, end, expected] of reviewedSections) {
    const locate = prefix => {
      const matches = headings.flatMap((heading, i) => heading === prefix.trimEnd() ? [i] : []);
      assert.equal(matches.length, 1, 'Missing or duplicate reviewed section ' + prefix);
      return matches[0];
    };
    const begin = locate(start);
    // Only spaces and tabs can fill a blank Markdown line. A BOM between
    // table rows and the next paragraph can itself create an extra row.
    const block = lines.slice(begin, locate(end))
      .map((line, i) => visible[begin + i]?.includes('|') ? cells(line) : line.replace(/[ \t]+$/, ''));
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
  const specLines = documentLines(requirements), matrixLines = documentLines(matrix);
  const source = table(specLines, features, ['编号', '功能', '第一版范围']);
  const target = table(specLines, cases, ['编号', '关联功能', '验收场景与通过条件']);
  const code = table(matrixLines, features, ['需求', '主要实现', '关联验收', '基线复核重点']);
  const reverse = table(matrixLines, cases, ['编号', '功能', '判据', '回归入口', '已有证据或缺口']);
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
  checkSections(requirements, specLines);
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
  const prerequisite = status(auditChecks, id => states.get(id));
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
