// Run from a built v0.1 checkout with the separately built RF4 merge as argument.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, relative } from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

const prior = resolve(process.argv[2]);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: prior, encoding: 'utf8' }).trim();
assert.equal(commit, '972bdee2e6651ae9901317528ec282e23beeb612');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const checks = [];
for (const path of ['package.json', 'package-lock.json']) {
  const baseline = json(join(prior, path)), current = json(path);
  baseline.version = current.version;
  if (baseline.packages) baseline.packages[''].version = current.version;
  assert.deepEqual(current, baseline);
}
assert.equal(sha('browsers.lock.json'), sha(join(prior, 'browsers.lock.json')));
checks.push('dependency-and-browser-locks');
const adapters = ['s52','s53','s54', 's54.1', 's54.2'];
const schemas = readdirSync('schemas').sort();
assert.deepEqual(schemas, readdirSync(join(prior, 'schemas')).sort());
assert.equal(schemas.length, 11);
const optional = (contract, name) => {
  assert.ok(Object.hasOwn(contract.properties, name));
  assert.ok(!(contract.required ?? []).includes(name));
  delete contract.properties[name];
};
for (const name of schemas) {
  const path = join('schemas',name), after = json(path), before = json(join(prior,path));
  if (name === 'event.schema.json') {
    before.oneOf[0].properties.data.properties.adapter_version.enum.push(...adapters);
    const page = after.oneOf.find(item => item.properties.type.const === 'page_result');
    optional(page.properties.data, 'evidence');
  }
  if (name === 'page.schema.json') optional(after, 'evidence');
  if (name === 'source.schema.json') {
    for (const key of ['session_clear_on_auth_failure','session_idle_seconds','credential_ref','http_request','evidence'])
      optional(after,key);
  }
  assert.deepEqual(after,before,path);
}
checks.push('all-rf4-schema-fields-preserved');
const root = 'dist/index.d.ts';
for (const line of read(join(prior,root)).trim().split('\n')) assert.ok(read(root).includes(line),line);
// Pin both sides of each fixture change. No test file is excluded.
const testRevisions = new Map([
  // The export fixture counts the temporary writer and the read-only
  // identity handle separately. Both must close exactly once.
  [join('tests', 'rf2f-ownership.test.mjs'), {
    rf4: '93ff52a8545fdc1b3ecca546974a66bcf0f6576166d14a5a360cc15426eca15e',
    current: '803f928f05d8b55bb347fceabeff54f90c769302d8d97e4e387fd36f12d16302',
  }],
  // The recovery fixture intercepts the actual log paths. Reopening now
  // uses O_APPEND without O_CREAT instead of the create-on-open 'a' flag.
  // Snapshot tests bind run_started to the hash of the frozen fixture.
  [join('tests', 'storage-ownership.test.mjs'), {
    rf4: 'c3522e0c7d99a27394f68aeac2760c87d6c2dcec4634bd49f5d1004149c3f0b2',
    current: 'd3c0250e2dcd3350ea01839cd5fa83b5a0cfd7f9df20ca070f3ad6d32233be45',
  }],
  [join('tests', 'rf2b-browser-lifecycle.test.mjs'), {
    rf4: '8d5277b33763ed4877d237b63458f4e18b9e0e496561bed86de50cbf4b0104a4',
    current: '75d863c4b4bcae1eb9e5c6520eee538c6809d901e04d9dc9cc9493c8ca8de356',
  }],
  [join('tests', 'run-decision.test.mjs'), {
    rf4: '0b8ff4619bad35ac6b7f047108fdf557692d283ab29f154cff04c3827297abd5',
    current: '2a921416e6b48257e9acb06c54c8a36c2280f3f0f34d672046fc281648c05c01',
  }],
  [join('tests', 'cleanup.test.mjs'), {
    rf4: 'c06fd41892aace1810cebf9e7b551ca299607c08dfb8bfe96847da6ba51b78f2',
    current: '3dd346d0de47572d5b0774bf074340f8226b7b484328df57b9fdcbed321a2e04',
  }],
  [join('tests', 'cleanup-execute.test.mjs'), {
    rf4: 'fa7911a921cff4894fe844c7bb1f54ca3a9d0985404a8a689e5e2e79ab010e10',
    current: '6cfb0514f0f5667319e662e716116469acfa97580571c0392e98153e40b887c8',
  }],
  [join('tests', 'collector.test.mjs'), {
    rf4: 'aabfcb4c403a332ae2259218ada7356f28e29b24b9ea29d1b0ad9f82613db6e4',
    current: '953470529b30f2c02a8731d3b31b99d33ffd1e8a0980807e39b2f01c4fabe7d6',
  }],
  // Snapshot and rebuild faults now run on a paused run reopened for
  // writing. The fixture asserts the temporary close fault was reached.
  [join('tests', 'review-finalization.test.mjs'), {
    rf4: 'c99e9f92ce53cca263dfe3d5032e08f3fd9a247b02c50df00ba3ac345523212b',
    current: 'b4c2049c91d97dd4dd1d323b5bd4b3e0aec9f0459339c8f7e31703e2cdd1dd12',
  }],
  [join('tests', 'recovery.test.mjs'), {
    rf4: '078a7f7335d00fe468e8cce90c0fe50becdd42755be7a50dfc6821e2e8235f3a',
    current: '821e42d3d6924cffabc615ca449b32fedce982fdfcf3c6c39795080dcc8615e0',
  }],
]);
const priorTests = readdirSync(join(prior,'tests'), { recursive:true, withFileTypes:true }).filter(e=>e.isFile());
assert.equal(priorTests.length, 54, 'Expected the complete RF4 test tree');
const revisedTests = [];
for (const entry of priorTests) {
  const path = join(entry.parentPath,entry.name);
  const name = relative(prior, path), revision = testRevisions.get(name);
  const original = sha(path);
  if (revision) {
    assert.equal(original, revision.rf4, path);
    revisedTests.push(name);
  }
  assert.equal(sha(name), revision?.current ?? original, name);
}
assert.equal(revisedTests.length, testRevisions.size);
checks.push('rf4-root-reexports-preserved', 'rf4-test-files-and-pinned-revisions');
function cycleEdges(edges) {
  const result = [];
  for (const [file, deps] of edges) for (const dep of deps) {
    const seen = new Set();
    function reaches(node) {
      if (node === file) return true;
      if (seen.has(node)) return false;
      seen.add(node);
      return [...edges.get(node)].some(reaches);
    }
    if (reaches(dep)) result.push(file + ' -> ' + dep);
  }
  return result.sort();
}
function localGraph(root, dir, ext, calls) {
  const paths = readdirSync(join(root, dir), { recursive: true }).filter(p => p.endsWith(ext));
  const edges = new Map();
  for (const path of paths) {
    const file = join(dir, path);
    const tree = ts.createSourceFile(file, read(join(root, file)), ts.ScriptTarget.Latest, true);
    const deps = new Set();
    function visit(node) {
      if (calls && ts.isCallExpression(node)) {
        const call = node.expression.getText(tree), key = call.split('.').at(-1);
        if (!calls.has(key)) calls.set(key, []);
        calls.get(key).push([file, call]);
      }
      const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
      if (spec && ts.isStringLiteral(spec) && spec.text.startsWith('.')) {
        deps.add(relative(root, resolve(root, file, '..', spec.text.replace(/\.js$/, ext))));
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    edges.set(file, deps);
  }
  for (const [file, deps] of edges) for (const dep of deps) assert.ok(edges.has(dep), file + ' -> ' + dep);
  return edges;
}
const calls = new Map(), graph = localGraph(process.cwd(), 'src', '.ts', calls);
const sources = [...graph.keys()];
const cycles = cycleEdges(graph), previousCycles = cycleEdges(localGraph(prior, 'src', '.ts'));
assert.deepEqual(cycles.filter(edge => !previousCycles.includes(edge)), []);
const compiled = localGraph(process.cwd(), 'dist', '.js');
assert.equal(compiled.size, graph.size);
assert.deepEqual(cycleEdges(compiled), []);
checks.push('no-new-source-cycles-including-types', 'acyclic-compiled-static-and-literal-dynamic-imports');
for (const method of ['commitPage', 'appendEvent', 'unreportedPages', 'unacknowledgedRecords']) {
  assert.deepEqual(calls.get(method), [['src/core/result-commit.ts', 'this.store.' + method]]);
}
assert.deepEqual(calls.get('page').filter(([, call]) => call === 'commits.page'), [['src/core/collect.ts', 'commits.page']]);
assert.deepEqual(calls.get('decideRun').map(([file]) => file), Array(3).fill('src/core/collect.ts'));
assert.deepEqual([...graph.get('src/core/run-decision.ts')].sort(), ['src/contracts/errors.ts', 'src/contracts/schemas.ts']);
checks.push('one-page-and-event-protocol-and-three-decision-boundaries');
console.log(JSON.stringify({status:'PASS',baseline:commit,checks,adapters,cycles,modules:graph.size,
  unchanged_test_files:priorTests.length - revisedTests.length, revised_test_files:revisedTests, schemas:schemas.length,
  limits:'Static calls and literal imports only. Runtime compatibility requires separate executable tests.'},null,2));
