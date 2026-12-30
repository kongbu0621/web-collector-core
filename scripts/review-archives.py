"""Recompute npm notice digests without extracting or executing packages."""
import argparse
import base64
from decimal import Decimal
import hashlib
import http.client
import io
import json
import math
from pathlib import Path
import re
import subprocess
import tarfile


NOTICE = re.compile(r'^(?:licen[cs]e|notice|copyright|copying|attribution|third[_. -]party)(?:[. _-]|\Z)', re.I | re.ASCII)
MAXIMUM = 128 * 1024 * 1024
SELECTORS = ('os', 'cpu', 'libc')


def require(condition, field):
    if not condition:
        raise ValueError(field)


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'duplicate field')
    return result


def number(token):
    # Match decodeJson's decimal round trip before the original spelling is lost.
    value = float(token)
    require(math.isfinite(value) and Decimal(token) == Decimal(str(value)), 'Invalid JSON number')
    return int(token) if not any(c in token for c in '.eE') else value


def parse(raw, *, allow_bom=False):
    return json.loads(raw.decode('utf-8-sig' if allow_bom else 'utf-8'), object_pairs_hook=unique,
                      parse_int=number, parse_float=number, parse_constant=number)


def same_json(left, right):
    # Extra peer metadata may contain nested flags. Python equates True with 1.
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, dict):
        return (isinstance(right, dict) and left.keys() == right.keys()
                and all(same_json(value, right[key]) for key, value in left.items()))
    if isinstance(left, list):
        return (isinstance(right, list) and len(left) == len(right)
                and all(same_json(a, b) for a, b in zip(left, right)))
    return left == right


def valid_package_name(name):
    return name.lower() not in ('node_modules', 'favicon.ico') and re.fullmatch(
        r'(?:@[\w.-]+/[\w-]|[a-zA-Z0-9])[\w.-]*', name, re.ASCII)


def package_name(path):
    # A scoped name consumes two components even when its leaf is node_modules.
    parts = path.split('/')
    i = 0
    while i < len(parts):
        require(parts[i] == 'node_modules' and i + 1 < len(parts), path)
        i += 1
        end = i + (2 if parts[i].startswith('@') else 1)
        name = '/'.join(parts[i:end])
        require(valid_package_name(name), path)
        i = end
    return name


def get(raw, args, name):
    require(valid_package_name(name), name)
    digest = base64.b64decode(raw['integrity'].removeprefix('sha512-'), validate=True)
    require(len(digest) == 64 and raw['integrity'] == 'sha512-' + base64.b64encode(digest).decode('ascii'), name)
    key = digest.hex()
    filename = name.split('/')[-1] + '-' + raw['version'] + '.tgz'
    endpoint = '/' + name + '/-/' + filename
    # Names have already been checked component by component. A pair of
    # dots inside a package name is legal and is not a directory component.
    require(re.fullmatch(r'[a-zA-Z0-9_.+-]+', raw['version']) and '..' not in raw['version'], name)
    require(raw['resolved'] == 'https://registry.npmjs.org' + endpoint, name)
    cached = args.cache / '_cacache/content-v2/sha512' / key[:2] / key[2:4] / key[4:]
    local = args.archives / (key + '.tgz')
    path = cached if cached.exists() else local
    missing = not path.exists()
    if missing:
        require(args.download_missing, 'missing ' + name)
        client = http.client.HTTPSConnection('registry.npmjs.org', timeout=60)
        try:
            client.request('GET', endpoint)
            response = client.getresponse()
            require(response.status == 200, name)
            data = response.read(MAXIMUM + 1)
        finally:
            client.close()
    else:
        require(path.is_file() and not path.is_symlink() and path.stat().st_size <= MAXIMUM, name)
        data = path.read_bytes()
    require(len(data) <= MAXIMUM and hashlib.sha512(data).digest() == digest, name)
    if missing:
        args.archives.mkdir(exist_ok=True, mode=0o700)
        with local.open('xb') as output:
            output.write(data)
    return data


def resolution_fields(manifest):
    # npm can omit empty dependency objects from the lock.
    result = {}
    for key in ('dependencies', 'optionalDependencies', 'peerDependencies'):
        entries = manifest.get(key, {})
        require(isinstance(entries, dict) and all(valid_package_name(name) and isinstance(v, str) and v
                                                  for name, v in entries.items()), key)
        if entries:
            result[key] = dict(sorted(entries.items()))
    # Validate both original maps before applying npm's optional overrides.
    if 'dependencies' in result:
        for name in result.get('optionalDependencies', {}):
            result['dependencies'].pop(name, None)
        if not result['dependencies']:
            del result['dependencies']
    meta = manifest.get('peerDependenciesMeta', {})
    require(isinstance(meta, dict) and all(valid_package_name(name) and isinstance(row, dict) and
            isinstance(row.get('optional', False), bool) for name, row in meta.items()), 'peerDependenciesMeta')
    if meta:
        result['peerDependenciesMeta'] = dict(sorted(meta.items()))
    for key in SELECTORS:
        if key in manifest:
            values = manifest[key]
            require(isinstance(values, list) and values and all(isinstance(v, str) and v for v in values), key)
            result[key] = values
    return result


def inspect(name, pin, data):
    seen, notes = set(), []
    manifest = None
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
        # npm pack uses package/; older @types archives use the unscoped name.
        root = None
        for entry in archive:
            prefix, _, path = entry.name.partition('/')
            if root is None:
                require(prefix == 'package' or name == '@types/' + prefix, name)
                root = prefix
            require(prefix == root, name)
            if entry.isdir():
                continue
            require(entry.isfile(), name)
            parts = path.split('/')
            require(not any(p in ('.', '..', '') for p in parts) and '\\' not in path and path not in seen, name)
            seen.add(path)
            if path == 'package.json':
                # Installed package.json permits a BOM, the candidate lock and catalogues do not.
                manifest = parse(archive.extractfile(entry).read(), allow_bom=True)
            # Only the package's own node_modules is separately inventoried.
            if parts[0] != 'node_modules' and NOTICE.match(parts[-1]):
                require(0 < entry.size <= 5_000_000, name)
                value = archive.extractfile(entry).read()
                notes.append({'name': path, 'sha256': hashlib.sha256(value).hexdigest()})
    require(manifest and manifest['name'] == name and manifest['version'] == pin['version'], name)
    license_id = pin['license']
    require(isinstance(license_id, str) and re.search(r'[^\s\ufeff]', license_id)
            and manifest['license'] == license_id, 'invalid license: ' + name)
    # JavaScript's default sort compares UTF-16 code units.
    return sorted(notes, key=lambda row: row['name'].encode('utf-16-be')), resolution_fields(manifest)


def check_dependencies(packages, installed):
    """A new catalogue must still resolve every required import from its importer."""
    project = packages['']
    root = 'node_modules/' + project['name']

    def resolve(parent, name):
        while True:
            key = (parent + '/' if parent else '') + 'node_modules/' + name
            if key in installed:
                return installed[key]
            if not parent:
                return None
            parent = parent.rpartition('/node_modules/')[0]

    require(root not in installed, 'consumer includes project')
    for name, version in resolution_fields(project).get('dependencies', {}).items():
        child = resolve(root, name)
        pin = packages['node_modules/' + name]
        require(child and child['version'] == version and child['integrity'] == pin['integrity'],
                'consumer direct dependency: ' + name)
    for path, pin in installed.items():
        parent = path.rpartition('/node_modules/')[0]
        require(not parent or parent == root or parent in installed, 'consumer parent: ' + path)
        for name, spec in pin.get('dependencies', {}).items():
            if name in pin.get('optionalDependencies', {}):
                continue
            child = resolve(path, name)
            require(child, 'consumer dependency: ' + name)
            if re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?', spec):
                require(child['version'] == spec, 'consumer exact dependency: ' + name)


def review_consumer(path, lock, source_notices, args):
    packages = lock['packages']
    # Preserve raw integer spelling and reject contradictory fields before
    # reading any changed archives. CI uses the same installation checks.
    reader = Path(__file__).resolve().parents[1] / '.github/ci/consumer-report.mjs'
    filename = f"{lock['name']}-{lock.get('version', '')}.tgz"
    receipt = subprocess.run(['node', str(reader), filename], input=path.read_bytes(), stdout=subprocess.PIPE, check=True)
    report = parse(receipt.stdout)
    deps = report['consumerDependencies']
    require(report['status'] == 'PASS', 'unverified consumer')
    excluded = deps['sourceOnly']
    require(excluded == sorted(set(excluded)) and all(p and p in packages for p in excluded), 'source only')
    changes = deps['differences']
    paths = [row['path'] for row in changes]
    require(paths == sorted(set(paths)) and not set(paths).intersection(excluded), 'consumer paths')
    results, manifests = {}, {}
    effective = {p: v for p, v in packages.items() if p and p not in excluded}
    for row in changes:
        key = row['path']
        name = package_name(key)
        require(set(row) == {'path', 'sourceVersion', 'version', 'license', 'integrity'}, key)
        require(row['sourceVersion'] == packages.get(key, {}).get('version'), key)
        require(any(packages.get(key, {}).get(k) != row[k] for k in ('version', 'license', 'integrity')), key)
        filename = name.rsplit('/', 1)[-1] + '-' + row['version'] + '.tgz'
        pin = dict(row, resolved='https://registry.npmjs.org/' + name + '/-/' + filename)
        results[key], manifests[key] = inspect(name, pin, get(pin, args, name))
        pin.update(manifests[key])
        effective[key] = pin
    omitted = deps['omitted']
    observed = report.get('consumerNotices')
    require(isinstance(observed, dict) and set(observed) == {'platform', 'packages'}, 'installed consumer notices')
    platform = observed['platform']
    require(platform in ('linux-x64', 'linux-arm64', 'win32-x64'), 'consumer platform')
    require(args is None or platform == args.platform, 'consumer target platform')
    # The lock includes hoisted dependencies of omitted optional branches.
    # Resolve those edges with the same code used by installation and CI.
    payload = json.dumps(dict(lock=lock, deps=deps, manifests=manifests, platform=platform)).encode()
    resolver = ['node', str(Path(__file__).with_name('consumer-resolution.mjs'))]
    expected = subprocess.run([*resolver, '--omissions'], input=payload, stdout=subprocess.PIPE, check=True)
    require(omitted == parse(expected.stdout), 'consumer omissions')
    installed = {p: pin for p, pin in effective.items() if p not in omitted}
    check_dependencies(packages, installed)
    notices = {p: results[p] if p in results else source_notices[p] for p in installed}
    require(observed['packages'] == notices, 'installed consumer notices')
    inventory = [{'path': p, 'version': pin['version'], 'license': pin['license'],
                  'integrity': pin['integrity'], 'installed': p not in omitted}
                 for p, pin in sorted(effective.items())]
    raw = json.dumps(inventory, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    require(deps['sha256'] == hashlib.sha256(raw).hexdigest(), 'consumer tree')
    require(deps['locked'] == len(inventory) and deps['installed'] == len(inventory) - len(omitted), 'consumer totals')
    # Validate the observed installation before comparing or writing a catalogue.
    # Omitted paths and the platform do not appear in the portable output.
    result = subprocess.run(resolver, input=payload, stdout=subprocess.PIPE, check=True)
    require(result.stdout == b'OK', 'consumer resolution was not verified')
    return dict(packages=results, differences=changes, sourceOnly=excluded, manifests=manifests)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, required=True)
    parser.add_argument('--archives', type=Path, required=True)
    parser.add_argument('--download-missing', action='store_true')
    parser.add_argument('--consumer', type=Path, help='Also verify the transitive delta recorded in consumer.json')
    parser.add_argument('--platform', choices=('linux-x64', 'linux-arm64', 'win32-x64'),
                        help='Expected consumer platform (default: linux-x64, the CI consumer job)')
    parser.add_argument('--output', type=Path, help='Write a new inventory instead of comparing to the committed one')
    args = parser.parse_args()
    if args.platform and not args.consumer:
        parser.error('--platform requires --consumer')
    args.platform = args.platform or 'linux-x64'
    lock = Path('package-lock.json').read_bytes()
    project = parse(lock)
    packages = project['packages']
    resolution_fields(packages[''])
    results = {}
    for path, pin in sorted(packages.items()):
        if not path:
            continue
        name = package_name(path)
        parent = path.rpartition('/node_modules/')[0]
        require(not parent or parent in packages, 'missing locked parent: ' + path)
        require(pin.get('name', name) == name and isinstance(pin.get('optional', False), bool),
                'source lock metadata: ' + path)
        results[path], manifest = inspect(name, pin, get(pin, args, name))
        require(same_json(manifest, resolution_fields(pin)), 'source manifest mismatch: ' + path)
    record = {'lock_sha256': hashlib.sha256(lock).hexdigest(), 'packages': results}
    filename = 'v01-npm-notices.json'
    if args.consumer:
        require(record == parse(Path('docs/evidence', filename).read_bytes()), 'source notice inventory mismatch')
        filename = 'v01-consumer-notices.json'
        record = dict(lock_sha256=record['lock_sha256'], **review_consumer(args.consumer, project, results, args))
        results = record['packages']
    if args.output:
        with args.output.open('x', encoding='utf-8', newline='\n') as file:
            json.dump(record, file, indent=2, ensure_ascii=False)
            file.write('\n')
    else:
        require(same_json(record, parse(Path('docs/evidence', filename).read_bytes())), 'notice inventory mismatch')
    print(json.dumps({'packages': len(results), 'files': sum(map(len, results.values())),
                      'without_separate_file': sum(not v for v in results.values())}))


if __name__ == '__main__':
    main()
