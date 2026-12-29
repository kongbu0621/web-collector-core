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


def package(root, name, **fields):
    raw = json.dumps(dict(name=name, version='1.0.0', license='MIT', **fields)).encode()
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as archive:
        entry = tarfile.TarInfo('package/package.json')
        entry.size = len(raw)
        archive.addfile(entry, io.BytesIO(raw))
    digest = hashlib.sha512(buf.getvalue())
    (root / (digest.hexdigest() + '.tgz')).write_bytes(buf.getvalue())
    return dict(version='1.0.0', license='MIT', **fields,
                resolved=f'https://registry.npmjs.org/{name}/-/{name}-1.0.0.tgz',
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
    lock = dict(name='example', packages=packages)
    (root / 'package-lock.json').write_text(json.dumps(lock))
    docs = root / 'docs/evidence'
    docs.mkdir(parents=True)
    subprocess.run([*command, '--output', 'docs/evidence/v01-npm-notices.json'], cwd=root, check=True)

    def check(omitted=(), excluded=(), options=(), error=None, with_extra=False, orphan=False):
        excluded = sorted(excluded) if with_extra else sorted([*excluded, extra])
        rows = [dict(path=p, version=v['version'], license=v['license'], integrity=v['integrity'], installed=p not in omitted)
                for p, v in sorted(packages.items()) if p and p not in excluded]
        changes = []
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
    check(omitted=[binary], options=['--platform', 'win32-x64'])
    check(omitted=[binary], options=['--platform', 'win32-x64', '--output', 'invalid.json'],
          orphan=True, error='Missing consumer parent')
    check(omitted=[binary], error='consumer omissions')
    check(omitted=[child], error='consumer omissions')
    check(with_extra=True, options=['--output', 'invalid.json'], error='Dependency range addon')
    for path, error in [(child, 'consumer dependency: child'), (binary, 'native dependency'), (loader, 'direct dependency'),
                        (peer, 'Missing peer')]:
        check(excluded=[path], options=['--output', 'invalid.json'], error=error)
    # The source lock alone cannot turn a required peer into an optional one.
    packages[loader]['peerDependenciesMeta']['peer'] = {'optional': True}
    (root / 'package-lock.json').write_text(json.dumps(lock))
    result = subprocess.run([*command, '--output', 'invalid.json'], cwd=root, capture_output=True, text=True)
    assert result.returncode and 'source manifest mismatch' in result.stderr
    assert not (root / 'invalid.json').exists()
