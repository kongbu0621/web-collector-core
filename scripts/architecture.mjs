// Structural checks for built checkouts. Read syntax only; never load a module
// from the tree under review.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function failDiagnostic(error) {
  const where = error.file?.fileName ?? 'tsconfig.json';
  assert.fail(where + ': ' + ts.flattenDiagnosticMessageText(error.messageText, '\n'));
}

// Compile an existing RF4 consumer through package exports. The package can
// be the checkout itself or a clean installation outside the source tree.
export function verifySdkConsumer(file, expectedEntry) {
  const options = {
    noEmit: true, strict: true, target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, types: ['node'],
    typeRoots: [fileURLToPath(new URL('../node_modules/@types', import.meta.url))],
  };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([file], options, host);
  const [error] = ts.getPreEmitDiagnostics(program);
  if (error) assert.fail('RF4 SDK consumer failed: ' + ts.formatDiagnostics([error], host));
  assert.ok(program.getSourceFile(expectedEntry), 'RF4 SDK consumer did not load ' + expectedEntry);
}

// Resolve JS against JS only. Normal TypeScript resolution prefers a .d.ts
// next to its implementation and can hide a missing runtime export.
function verifyRuntimeLinks(root, paths) {
  const options = { allowJs: true, checkJs: true, noEmit: true, noLib: true, types: [], module: ts.ModuleKind.ESNext };
  const host = ts.createCompilerHost(options);
  host.resolveModuleNameLiterals = (names, from) => names.map(({ text }) => ({
    resolvedModule: text.startsWith('.') ? { resolvedFileName: resolve(dirname(from), text), extension: ts.Extension.Js } : undefined,
  }));
  const program = ts.createProgram(paths.map(path => join(root, path)), options, host);
  const [invalid] = program.getSyntacticDiagnostics();
  if (invalid) failDiagnostic(invalid);
  const checker = program.getTypeChecker();
  for (const file of program.getSourceFiles()) {
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      if (!statement.moduleSpecifier?.text.startsWith('.')) continue;
      const clause = statement.importClause;
      const bindings = clause?.namedBindings ?? statement.exportClause;
      const names = bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
        ? bindings.elements.map(item => item.name) : [];
      if (clause?.name) names.push(clause.name);
      for (const name of names) {
        const symbol = checker.getSymbolAtLocation(name);
        const target = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
        assert.ok(target?.declarations?.length, file.fileName + ': unresolved runtime binding ' + name.text);
      }
    }
  }
}

// A matching index.d.ts alone says nothing about the declarations it forwards.
// Emit in memory so a stale or missing file cannot be repaired by the check.
function declarationTokens(path, text) {
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  assert.equal(tree.parseDiagnostics.length, 0, 'Invalid declaration: ' + path);
  const tokens = [];
  function visit(node) {
    if (ts.isToken(node)) tokens.push(ts.isStringLiteral(node) ? JSON.stringify(node.text) : node.getText(tree));
    else for (const child of node.getChildren(tree)) visit(child);
  }
  visit(tree);
  return tokens;
}

function emitBuild(root, declarationsOnly) {
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) failDiagnostic(config.error);
  const { fileNames, options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  if (errors.length) failDiagnostic(errors[0]);
  const program = ts.createProgram(fileNames, {
    ...options, declaration: true, emitDeclarationOnly: declarationsOnly, noEmitOnError: true,
  });
  const emitted = new Map();
  const result = program.emit(undefined, (file, text, bom) => {
    if (!declarationsOnly || file.endsWith('.d.ts')) emitted.set(relative(root, file), bom ? '\uFEFF' + text : text);
  });
  if (result.diagnostics.length) failDiagnostic(result.diagnostics[0]);
  assert.ok(!result.emitSkipped && emitted.size, 'No build outputs emitted');
  return emitted;
}

// tsc leaves files from removed modules in dist. Compare the actual tarball
// inventory and installed bytes with a fresh emit, without updating dist.
export function verifyPackagedBuild(root, files, installed) {
  const emitted = emitBuild(root, false);
  const expected = [...emitted.keys()].map(file => file.split(sep).join('/')).sort();
  const packed = files.map(file => file.path).filter(path => path.startsWith('dist/')).sort();
  assert.deepEqual(packed, expected, 'Packed dist paths differ from the current build');
  for (const [file, text] of emitted) {
    const bytes = readFileSync(join(installed, file));
    assert.ok(bytes.equals(Buffer.from(text)), 'Installed file differs from the current build: ' + file);
  }
  return emitted.size;
}

export function verifyDeclarations(root) {
  const emitted = emitBuild(root, true);
  const files = readdirSync(join(root, 'dist'), { recursive: true }).filter(p => p.endsWith('.d.ts'));
  assert.deepEqual(files.map(p => join('dist', p)).sort(), [...emitted.keys()].sort(), 'Compiled declaration paths differ');
  for (const [file, expected] of emitted) {
    // verifyReexports compares grouped and reordered public names separately.
    if (file === join('dist', 'index.d.ts')) continue;
    const actual = readFileSync(join(root, file), 'utf8');
    if (actual !== expected) assert.deepEqual(declarationTokens(file, actual), declarationTokens(file, expected),
      'Stale declaration: ' + file);
  }
  return emitted.size;
}

export function sourceModules(root, calls) {
  const graph = localGraph(root, 'src', '.ts', calls);
  return { graph, cycles: cycleEdges(graph) };
}

export function verifyModules(root, prior) {
  const calls = new Map(), { graph, cycles } = sourceModules(root, calls);
  const previousCycles = sourceModules(prior).cycles;
  assert.deepEqual(cycles.filter(edge => !previousCycles.includes(edge)), [], 'New source cycles');
  const compiledCalls = new Map(), compiled = localGraph(root, 'dist', '.js', compiledCalls);
  const expected = [...graph.keys()].map(file => file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'));
  assert.deepEqual([...compiled.keys()].sort(), expected.sort(), 'Compiled module paths differ from source');
  assert.deepEqual(cycleEdges(compiled), [], 'Compiled module cycles');
  verifyCalls(calls, 'src', '.ts');
  verifyCalls(compiledCalls, 'dist', '.js');
  verifyRuntimeLinks(root, [...compiled.keys()]);
  assert.deepEqual([...graph.get('src/core/run-decision.ts')].sort(), ['src/contracts/errors.ts', 'src/contracts/schemas.ts']);
  return { cycles, modules: graph.size };
}
