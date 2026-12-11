"""Run from a built RF2b checkout; argv[1] is the separately built RF2a checkout."""
from pathlib import Path
import copy
import hashlib
import json
import re
import sys

old = Path(sys.argv[1])
assert old.is_absolute()
old_evidence = json.loads((old / 'docs/evidence/rf2a-validation.json').read_text())
for name, expected in old_evidence['source_manifest']['files'].items():
    assert hashlib.sha256((old / name).read_bytes()).hexdigest() == expected, name
for name in ['dist/index.d.ts', 'dist/core/collect.d.ts', 'dist/core/capabilities.d.ts']:
    assert (old / name).read_bytes() == Path(name).read_bytes(), name
for path in sorted(Path('schemas').glob('*.json')):
    before = json.loads((old / path).read_text())
    after = json.loads(path.read_text())
    if path.name == 'event.schema.json':
        expected = copy.deepcopy(before)
        expected['oneOf'][0]['properties']['data']['properties']['adapter_version']['enum'].append('rf2b')
        assert expected == after
    else:
        assert before == after, path
before = json.loads((old / 'package-lock.json').read_text())
after = json.loads(Path('package-lock.json').read_text())
before['version'] = after['version']
before['packages']['']['version'] = after['packages']['']['version']
assert before == after
before = json.loads((old / 'package.json').read_text())
after = json.loads(Path('package.json').read_text())
before['version'] = after['version']
assert before == after

files = list(Path('dist').rglob('*.js'))
graph = {str(path): [] for path in files}
for path in files:
    for relative in re.findall(r'(?:from\s+|import\s*)[\x27\x22](\.[^\x27\x22]+)[\x27\x22]', path.read_text()):
        target = str((path.parent / relative).resolve().relative_to(Path.cwd()))
        if target in graph:
            graph[str(path)].append(target)
visiting, done = set(), set()
def visit(path):
    assert path not in visiting, ('cycle', path)
    if path in done:
        return
    visiting.add(path)
    for target in graph[path]:
        visit(target)
    visiting.remove(path)
    done.add(path)
for path in graph:
    visit(path)
assert graph['dist/core/run-decision.js'] == ['dist/contracts/errors.js']
assert graph['dist/core/cleanup-decision.js'] == ['dist/contracts/errors.js']
assert graph['dist/core/resource-scope.js'] == []
assert graph['dist/core/lifecycle.js'] == ['dist/contracts/errors.js']
assert graph['dist/backends/browser-errors.js'] == ['dist/contracts/errors.js']
assert (old / 'browsers.lock.json').read_bytes() == Path('browsers.lock.json').read_bytes()
print(json.dumps({
    'status': 'PASS',
    'checks': ['RF2a-input-hashes-match', 'public-root-and-collect-capabilities-declarations-unchanged',
               '11-schemas-only-add-rf2b-adapter-version', 'package-and-lock-only-own-version-changed',
               'compiled-local-static-import-graph-acyclic', 'decision-runtime-dependency-only-contract-errors'],
    'compiled_modules': len(graph),
    'decision_dependencies': graph['dist/core/run-decision.js'],
    'cleanup_dependencies': graph['dist/core/cleanup-decision.js'],
    'resource_scope_dependencies': graph['dist/core/resource-scope.js'],
    'limitations': 'Static local import graph; dynamic external dependency internals are not certified.'
}, indent=2))
