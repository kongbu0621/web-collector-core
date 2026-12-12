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
const adapters = ['s52','s53','s54'];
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
const priorTests = readdirSync(join(prior,'tests'), { recursive:true, withFileTypes:true }).filter(e=>e.isFile());
for (const entry of priorTests) {
  const path = join(entry.parentPath,entry.name);
  assert.equal(sha(path),sha(relative(prior,path)));
}
checks.push('rf4-root-reexports-preserved', 'prior-test-files-byte-identical');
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
  unchanged_test_files:priorTests.length, schemas:schemas.length,
  limits:'Static calls and literal imports only. Runtime compatibility requires separate executable tests.'},null,2));
