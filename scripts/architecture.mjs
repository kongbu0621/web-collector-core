// Structural checks for built checkouts. Read syntax only; never load a module
// from the tree under review.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import ts from 'typescript';

function parse(root, file) {
  const text = readFileSync(join(root, file), 'utf8');
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const error = tree.parseDiagnostics[0];
  if (error) assert.fail(`${file}:${error.start} ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  return tree;
}

// RF4 exposes named re-exports. Retain their module, original symbol, public
// name and type/value distinction across formatting and grouping changes.
function reexports(root, file) {
  const entries = new Map();
  for (const statement of parse(root, file).statements) {
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier ||
        !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
    for (const item of statement.exportClause.elements) {
      const name = item.name.text;
      assert.ok(!entries.has(name), `${file}: duplicate export ${name}`);
      entries.set(name, {
        module: statement.moduleSpecifier.text,
        original: (item.propertyName ?? item.name).text,
        typeOnly: statement.isTypeOnly || item.isTypeOnly,
      });
    }
  }
  return entries;
}

function checkEntry(root) {
  const source = reexports(root, 'src/index.ts');
  assert.ok(source.size, 'Missing public exports in src/index.ts');
  assert.deepEqual(reexports(root, 'dist/index.d.ts'), source, 'dist/index.d.ts disagrees with src/index.ts');
  const values = new Map([...source].filter(([, entry]) => !entry.typeOnly));
  assert.deepEqual(reexports(root, 'dist/index.js'), values, 'dist/index.js disagrees with src/index.ts');
  return source;
}

export function verifyReexports(root, prior) {
  const current = checkEntry(root);
  for (const [name, entry] of checkEntry(prior)) assert.deepEqual(current.get(name), entry, `RF4 export ${name}`);
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
      ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  return node;
}

function literal(node) {
  const value = unwrap(node);
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function dependency(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return literal(node.moduleSpecifier);
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return literal(node.argument.literal);
  if (ts.isExternalModuleReference(node)) return literal(node.expression);
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return literal(node.arguments[0]);
}

function callPath(expression) {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return [node.text];
  if (node.kind === ts.SyntaxKind.ThisKeyword) return ['this'];
  if (ts.isPropertyAccessExpression(node)) return [...callPath(node.expression), node.name.text];
  if (ts.isElementAccessExpression(node)) return [...callPath(node.expression), literal(node.argumentExpression)];
  return [undefined];
}

function decisionPhase(call) {
  const input = unwrap(call.arguments[0]);
  if (!input || !ts.isObjectLiteralExpression(input)) return;
  const phases = input.properties.filter(p => ts.isPropertyAssignment(p) && p.name.text === 'phase');
  if (phases.length === 1) return literal(phases[0].initializer);
}

function localGraph(root, dir, ext, calls) {
  const paths = readdirSync(join(root, dir), { recursive: true }).filter(p => p.endsWith(ext));
  const edges = new Map();
  for (const path of paths) {
    const file = posix.join(dir, path.split(sep).join('/'));
    const tree = parse(root, file);
    const deps = new Set();
    function visit(node) {
      if (calls && ts.isCallExpression(node)) {
        const parts = callPath(node.expression), key = parts.at(-1);
        if (key) {
          if (!calls.has(key)) calls.set(key, []);
          calls.get(key).push([file, key === 'decideRun' ? decisionPhase(node) : parts.join('.')]);
        }
      }
      const spec = dependency(node);
      if (spec?.startsWith('.')) deps.add(posix.join(posix.dirname(file), spec.replace(/\.js$/, ext)));
      ts.forEachChild(node, visit);
    }
    visit(tree);
    edges.set(file, deps);
  }
  for (const [file, deps] of edges) for (const dep of deps) assert.ok(edges.has(dep), file + ' -> ' + dep);
  return edges;
}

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

function verifyCalls(calls, dir, ext) {
  const collect = dir + '/core/collect' + ext;
  for (const method of ['commitPage', 'appendEvent', 'unreportedPages', 'unacknowledgedRecords']) {
    assert.deepEqual(calls.get(method), [[dir + '/core/result-commit' + ext, 'this.store.' + method]], dir + ': ' + method);
  }
  const pages = (calls.get('page') ?? []).filter(([, call]) => call === 'commits.page');
  assert.deepEqual(pages, [[collect, 'commits.page']], collect + ': commits.page');
  const phases = ['before_cleanup', 'stops', 'before_commit'];
  assert.deepEqual(calls.get('decideRun'), phases.map(phase => [collect, phase]), collect + ': decideRun');
}

export function verifyModules(root, prior) {
  const calls = new Map(), graph = localGraph(root, 'src', '.ts', calls);
  const cycles = cycleEdges(graph), previousCycles = cycleEdges(localGraph(prior, 'src', '.ts'));
  assert.deepEqual(cycles.filter(edge => !previousCycles.includes(edge)), [], 'New source cycles');
  const compiledCalls = new Map(), compiled = localGraph(root, 'dist', '.js', compiledCalls);
  const expected = [...graph.keys()].map(file => file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'));
  assert.deepEqual([...compiled.keys()].sort(), expected.sort(), 'Compiled module paths differ from source');
  assert.deepEqual(cycleEdges(compiled), [], 'Compiled module cycles');
  verifyCalls(calls, 'src', '.ts');
  verifyCalls(compiledCalls, 'dist', '.js');
  assert.deepEqual([...graph.get('src/core/run-decision.ts')].sort(), ['src/contracts/errors.ts', 'src/contracts/schemas.ts']);
  return { cycles, modules: graph.size };
}
