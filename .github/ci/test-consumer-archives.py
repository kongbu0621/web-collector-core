"""Offline CLI regression with tiny real npm tarballs and recomputed tree digests."""
import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile


def package(root, name, *, files=(), prefix='package', file_prefix=None, license_id='MIT', bom=False, **fields):
    manifest = dict(name=name, version='1.0.0', license=license_id, **fields)
    raw = json.dumps(manifest).encode('utf-8-sig' if bom else 'utf-8')
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as archive:
        entry = tarfile.TarInfo(prefix + '/package.json')
        entry.size = len(raw)
        archive.addfile(entry, io.BytesIO(raw))
        for path in files:
            entry = tarfile.TarInfo((file_prefix or prefix) + '/' + path)
            entry.size = 1
            archive.addfile(entry, io.BytesIO(b'x'))
    digest = hashlib.sha512(buf.getvalue())
    (root / (digest.hexdigest() + '.tgz')).write_bytes(buf.getvalue())
    return dict(version='1.0.0', license=license_id, **fields,
                resolved=f'https://registry.npmjs.org/{name}/-/{name.split("/")[-1]}-1.0.0.tgz',
                integrity='sha512-' + base64.b64encode(digest.digest()).decode())


with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    command = [sys.executable, '-IB', str(Path('scripts/review-archives.py').resolve()),
               '--cache', 'empty', '--archives', '.']
    loader, child, binary, peer, extra = ('node_modules/' + name for name in ('loader', 'child', 'binary', 'peer', 'addon'))
    packages = {'': dict(name='example', dependencies={'loader': '1.0.0'}),
                loader: package(root, 'loader', dependencies={'child': '^1.0.0'},
                                optionalDependencies={'binary': '1.0.0', 'addon': '^2.0.0'},
                                peerDependencies={'peer': '<2.0.0', 'extra': '^1.0.0'},
                                peerDependenciesMeta={'extra': {'optional': True}}),
                child: package(root, 'child', os=['!darwin'], cpu=['any']),
                binary: package(root, 'binary', os=['linux'], cpu=['x64'], libc=['!musl']),
                peer: package(root, 'peer'), extra: package(root, 'addon')}
    parent = 'node_modules/@sample/node_modules'
    packages[parent] = package(root, '@sample/node_modules')
    packages['node_modules/@appnode_modules/leaf'] = package(root, '@appnode_modules/leaf')
    lock = dict(name='example', version='1.0.0', packages=packages)
    for reserved in ['node_modules', 'NODE_MODULES', 'favicon.ico', '_leaf', '-leaf']:
        key = 'node_modules/' + reserved
        packages[key] = package(root, reserved)
        (root / 'package-lock.json').write_text(json.dumps(lock))
        result = subprocess.run([*command, '--output', 'invalid.json'], cwd=root, capture_output=True, text=True)
        assert result.returncode and key in result.stderr and not (root / 'invalid.json').exists(), result
        del packages[key]
    for name in ['@demo/_leaf', '@demo/-leaf', 'leaf..name']:
        packages['node_modules/' + name] = package(root, name)
    descendant = binary + '/' + child
    packages[descendant] = packages[child]
    (root / 'package-lock.json').write_text(json.dumps(lock))
    docs = root / 'docs/evidence'
    docs.mkdir(parents=True)
    subprocess.run([*command, '--output', 'docs/evidence/v01-npm-notices.json'], cwd=root, check=True)

    def check(omitted=(), excluded=(), options=(), error=None, with_extra=False, orphan=False, scoped=False):
        excluded = sorted(excluded) if with_extra else sorted([*excluded, extra])
        rows = [dict(path=p, version=v['version'], license=v['license'], integrity=v['integrity'], installed=p not in omitted)
                for p, v in sorted(packages.items()) if p and p not in excluded]
        changes = []
        if scoped:
            path = parent + '/node_modules/@node_modules/leaf'
            pin = package(root, '@node_modules/leaf')
            fields = dict(path=path, version=pin['version'], license=pin['license'], integrity=pin['integrity'])
            rows.append(dict(**fields, installed=True))
            rows.sort(key=lambda row: row['path'])
            changes.append(dict(**fields, sourceVersion=None))
        if orphan:
            path = 'node_modules/missing/' + binary
            pin = packages[binary]
            fields = dict(path=path, version=pin['version'], license=pin['license'], integrity=pin['integrity'])
            rows.append(dict(**fields, installed=False))
            rows.sort(key=lambda row: row['path'])
            omitted = sorted([*omitted, path])
            changes.append(dict(**fields, sourceVersion=None))
        digest = hashlib.sha256(json.dumps(rows, separators=(',', ':')).encode()).hexdigest()
        deps = dict(locked=len(rows), installed=len(rows) - len(omitted), sha256=digest,
                    sourceOnly=excluded, omitted=omitted, differences=changes)
        notices=dict(platform=options[1] if '--platform' in options else 'linux-x64', packages={r['path']: [] for r in rows if r['installed']})
        (root / 'consumer.json').write_text(json.dumps(dict(status='PASS', consumerDependencies=deps, consumerNotices=notices)))
        result = subprocess.run([*command, '--consumer', 'consumer.json', *options], cwd=root, capture_output=True, text=True)
        if error:
            assert result.returncode and error in result.stderr, result
            assert not (root / 'invalid.json').exists()
        else:
            result.check_returncode()

    check(options=['--output', 'docs/evidence/v01-consumer-notices.json'])
    check()
    # Reject conflicting evidence before writing a replacement inventory,
    # including decimal spellings which would round to the correct integer.
    consumer = root / 'consumer.json'
    valid = consumer.read_text()
    count = str(json.loads(valid)['consumerDependencies']['locked'])
    for invalid in ['\ufeff' + valid, '{"failure":true,' + valid[1:], '{"review":{"status":"FAIL"},' + valid[1:],
                    '{"status":"PASS",' + valid[1:], '{"files":1,' + valid[1:],
                    *(valid.replace('"locked": ' + count, '"locked": ' + count + suffix)
                      for suffix in ['.0', 'e0', '.0000000000000001'])]:
        assert invalid != valid
        consumer.write_text(invalid, encoding='utf-8')
        result = subprocess.run([*command, '--consumer', 'consumer.json', '--output', 'invalid.json'],
                                cwd=root, capture_output=True)
        assert result.returncode and not (root / 'invalid.json').exists(), result
    policy = json.loads(Path('.github/ci/pr21.json').read_bytes())
    full = dict(json.loads(valid), package='example-1.0.0.tgz', sha256='0' * 64, inspectedRuns=18,
                files=100, buildFiles=20, assets=5 + policy['schemas'], checks=policy['consumer'])
    for edit in [{}, {'inspectedRuns': 22}, {'checks': full['checks'][:-1]}, {'failure': True},
                 {'files': True}, {'package': 'other.tgz'}, {'sha256': 'wrong'}]:
        consumer.write_text(json.dumps(dict(full, **edit)))
        result = subprocess.run([*command, '--consumer', 'consumer.json'], cwd=root, capture_output=True)
        assert (result.returncode == 0) == (not edit), result
    check(scoped=True, options=['--output', 'scoped.json'])
    scoped = json.loads((root / 'scoped.json').read_bytes())
    owner = parent + '/node_modules/@node_modules/leaf'
    assert list(scoped['manifests']) == [owner] and scoped['packages'] == {owner: []}
    # The installer must accept this exact archive index after review.
    subprocess.run(['node', '--input-type=module', '-e', """
        import { checkConsumerNoticeIndex } from './scripts/dependency-notices.mjs';
        import { readFileSync } from 'node:fs';
        import assert from 'node:assert/strict';
        const catalog = JSON.parse(readFileSync(0));
        checkConsumerNoticeIndex(catalog);
        const [owner] = Object.keys(catalog.packages);
        for (const invalid of [null, {}, [null]]) {
          catalog.packages[owner] = invalid;
          assert.throws(() => checkConsumerNoticeIndex(catalog));
        }
        delete catalog.packages[owner];
        assert.throws(() => checkConsumerNoticeIndex(catalog));
    """], check=True, input=(root / 'scoped.json').read_bytes())
    check(omitted=[binary, descendant], options=['--platform', 'win32-x64'])
    # Windows omits this Linux binary, but it must remain in the portable
    # resolution even when every total and digest matches the Windows tree.
    check(excluded=[binary, descendant], options=['--platform', 'win32-x64', '--output', 'invalid.json'],
          error='native dependency: binary')
    check(omitted=[binary], options=['--platform', 'win32-x64'], error='consumer omissions')
    check(omitted=[binary, descendant], options=['--platform', 'win32-x64', '--output', 'invalid.json'],
          orphan=True, error='Missing consumer parent')
    check(omitted=[binary], error='consumer omissions')
    check(omitted=[child], error='consumer omissions')
    check(with_extra=True, options=['--output', 'invalid.json'], error='Dependency range addon')
    for path, error in [(child, 'consumer dependency: child'), (binary, 'native dependency'), (loader, 'direct dependency'),
                        (peer, 'Missing peer')]:
        check(excluded=[path, descendant] if path == binary else [path], options=['--output', 'invalid.json'], error=error)
    # A top-level installation can belong exclusively to an optional branch.
    # When another importer needs the same copy it must remain installed.
    host, shared = 'node_modules/host', 'node_modules/shared'
    packages[host] = package(root, 'host', os=['darwin'], dependencies={'shared': '1.0.0'})
    packages[shared] = package(root, 'shared')
    packages['']['optionalDependencies'] = {'host': '1.0.0'}
    for shared_elsewhere in [False, True]:
        if shared_elsewhere:
            packages['']['optionalDependencies']['shared'] = '1.0.0'
        (root / 'package-lock.json').write_text(json.dumps(lock))
        subprocess.run([*command, '--output', f'branch-{shared_elsewhere}.json'], cwd=root, check=True)
        (docs / 'v01-npm-notices.json').write_bytes((root / f'branch-{shared_elsewhere}.json').read_bytes())
        expected = [host] if shared_elsewhere else [host, shared]
        check(omitted=expected, options=['--output', f'checked-{shared_elsewhere}.json'])
        check(omitted=[host, shared] if shared_elsewhere else [host],
              options=['--output', 'invalid.json'], error='consumer omissions')
    # A required, incompatible child removes an optional parent, but not
    # a helper which is still required outside the optional branch.
    packages[host] = package(root, 'host', dependencies={'shared': '1.0.0', 'leaf': '1.0.0'})
    leaf = 'node_modules/leaf'
    packages[leaf] = package(root, 'leaf', os=['darwin'])
    (root / 'package-lock.json').write_text(json.dumps(lock))
    subprocess.run([*command, '--output', 'reverse.json'], cwd=root, check=True)
    (docs / 'v01-npm-notices.json').write_bytes((root / 'reverse.json').read_bytes())
    check(omitted=[host, leaf], options=['--output', 'checked-reverse.json'])
    check(omitted=[host, leaf, shared], options=['--output', 'invalid.json'], error='consumer omissions')
    check(omitted=[leaf], options=['--output', 'invalid.json'], error='consumer omissions')
    # npm removes the shadowed dependency from its lock, while the tarball
    # still declares it. A project may also have only optional imports.
    packages[host] = package(root, 'host', dependencies={'shared': '9.0.0'}, optionalDependencies={'shared': '1.0.0'})
    del packages[host]['dependencies']
    packages['']['dependencies']['shared'] = '9.0.0'
    (root / 'package-lock.json').write_text(json.dumps(lock))
    subprocess.run([*command, '--output', 'override.json'], cwd=root, check=True)
    (docs / 'v01-npm-notices.json').write_bytes((root / 'override.json').read_bytes())
    check(omitted=[leaf], options=['--output', 'checked-override.json'])
    # The source lock alone cannot turn a required peer into an optional one.
    packages[loader]['peerDependenciesMeta']['peer'] = {'optional': True}
    (root / 'package-lock.json').write_text(json.dumps(lock))
    result = subprocess.run([*command, '--output', 'invalid.json'], cwd=root, capture_output=True, text=True)
    assert result.returncode and 'source manifest mismatch' in result.stderr
    assert not (root / 'invalid.json').exists()

    # Match noticesFor's ASCII case folding and UTF-16 filename order.
    names = ['docs/node_modules/NOTICE', '\U0001f600/LICENSE', '\ue000/NOTICE']
    files = [*reversed(names), 'L\u0130CENSE', 'node_modules/nested/LICENSE', 'LICENSE\n']
    packages = {'': lock['packages'][''], loader: package(root, 'loader', files=files)}
    lock['packages'] = packages
    (root / 'package-lock.json').write_text(json.dumps(lock))
    subprocess.run([*command, '--output', 'unicode.json'], cwd=root, check=True)
    notes = json.loads((root / 'unicode.json').read_bytes())['packages'][loader]
    assert [row['name'] for row in notes] == names

    # npm pack uses package/ even for @types. Older archives use the leaf.
    types = 'node_modules/@types/fixture'
    for prefix in ('package', 'fixture'):
        pin = package(root, '@types/fixture', prefix=prefix, files=['LICENSE'], bom=prefix == 'fixture',
                      peerDependenciesMeta={'peer': {'weights': [0.125, 1e-7, 9007199254740992]}})
        (root / 'package-lock.json').write_text(json.dumps(dict(lock, packages={'': {}, types: pin})))
        output = f'types-{prefix}.json'
        subprocess.run([*command, '--output', output], cwd=root, check=True)
        assert json.loads((root / output).read_bytes())['packages'][types] == [
            {'name': 'LICENSE', 'sha256': hashlib.sha256(b'x').hexdigest()}]

    def reject_pin(path, pin, error):
        invalid = {path: pin}
        invalid.setdefault('', {})
        (root / 'package-lock.json').write_text(json.dumps(dict(lock, packages=invalid)))
        result = subprocess.run([*command, '--output', 'invalid.json'], cwd=root, capture_output=True, text=True)
        assert result.returncode and error in result.stderr and not (root / 'invalid.json').exists(), result

    for prefix, other in [('package', 'fixture'), ('fixture', 'package'), ('unrelated', 'unrelated')]:
        reject_pin(types, package(root, '@types/fixture', prefix=prefix, file_prefix=other, files=['LICENSE']),
                   '@types/fixture')
    reject_pin(loader, package(root, 'loader', prefix='loader'), 'loader')
    for invalid in ('', ' \ufeff\t', None, 1, ['MIT']):
        reject_pin(loader, package(root, 'loader', license_id=invalid), 'invalid license')
    reject_pin('', {'dependencies': {'-bad': '1.0.0'}}, 'dependencies')

    # Only third-party manifests may include the optional byte order mark.
    lock_file = root / 'package-lock.json'
    lock_file.write_text(json.dumps(dict(lock, packages=packages)), encoding='utf-8-sig')
    result = subprocess.run([*command, '--output', 'invalid.json'], cwd=root, capture_output=True)
    assert result.returncode and b'BOM' in result.stderr and not (root / 'invalid.json').exists(), result

    # The lock and the raw manifest must each be readable without rounding.
    for value in (float('nan'), float('inf'), -float('inf'), 9007199254740993):
        pin = package(root, 'loader', peerDependenciesMeta={'peer': {'weight': value}})
        pin.pop('peerDependenciesMeta')
        reject_pin(loader, pin, 'Invalid JSON number')
        reject_pin(loader, dict(packages[loader], extra=value), 'Invalid JSON number')
    # Python considers 1 == True even inside nested declaration metadata.
    pin = package(root, 'loader', peerDependenciesMeta={'peer': {'flags': [True]}})
    pin['peerDependenciesMeta']['peer']['flags'] = [1]
    reject_pin(loader, pin, 'source manifest mismatch')
    reject_pin(loader, dict(packages[loader], name='other'), 'source lock metadata')
    reject_pin(loader, dict(packages[loader], optional='false'), 'source lock metadata')
    reject_pin('node_modules/missing/' + loader, packages[loader], 'missing locked parent')
    reject_pin(loader, package(root, 'loader', optionalDependencies={'-bad': '*'}), 'optionalDependencies')
