// Run from a built RF4 checkout with a separately built PR #1 merge as argument.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, relative } from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

const prior = resolve(process.argv[2]);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: prior, encoding: 'utf8' }).trim();
assert.equal(commit, '5176513b5a813606da77c14eca0d930b35dc6dd2');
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
const adapters = ['rf1', 'rf2a', 'rf2b', 'rf2c', 'rf2d', 'rf2e', 'rf2f', 'rf3'];
const schemas = readdirSync('schemas').sort();
assert.deepEqual(schemas, readdirSync(join(prior, 'schemas')).sort());
assert.equal(schemas.length, 11);
for (const schema of schemas) {
  const path = join('schemas', schema), baseline = json(join(prior, path));
  if (schema === 'event.schema.json') baseline.oneOf[0].properties.data.properties.adapter_version.enum.push(...adapters);
  assert.deepEqual(json(path), baseline, path);
}
checks.push('schemas-only-add-runtime-identifiers');
const root = 'dist/index.d.ts';
assert.equal(read(root), read(join(prior, root)));
const declarations = [...new Set([...read(root).matchAll(/from '(.+?)\.js'/g)].map(m => join('dist', m[1] + '.d.ts')))];
for (const file of declarations) {
  const before = read(join(prior, file));
  let after = read(file);
  if (file === 'dist/contracts/schemas.d.ts') {
    for (const value of adapters) after = after.replace('            ' + value + ': "' + value + '";\n', '');
  }
  if (file === 'dist/storage/run-store.d.ts') {
    // Only readRun is re-exported from this internal module.
    const tail = 'export declare function readRun(';
    assert.ok(before.includes(tail) && after.includes(tail));
    assert.equal(before.slice(before.indexOf(tail)), after.slice(after.indexOf(tail)));
  } else assert.equal(after, before, file);
}
checks.push('root-and-reexported-types');
// Check source cycles including erased type imports against the PR #1 baseline.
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
const rf3 = json('docs/evidence/rf3-validation.json');
for (const [path, expected] of Object.entries(rf3.validation_input_manifest.files)) assert.equal(sha(path), expected, path);
assert.deepEqual(sources.sort(), Object.keys(rf3.source_manifest.files).filter(path => path.startsWith('src/')).sort());
checks.push('rf3-runtime-and-prior-test-inputs-intact');
console.log(JSON.stringify({ status: 'PASS', previous_commit: commit, checks, declarations, adapters, cycles, previousCycles, modules: graph.size,
  limits: 'Literal imports and direct calls only. Resource ownership and failure handling also require executable tests and review.' }, null, 2));
