"""Verify the nine browser archives and their notice inventory, offline."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit
import zipfile


def unique(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError('duplicate field')
    return row


def decode(data):
    return json.loads(data.decode('utf-8'), object_pairs_hook=unique)


def inspect(folder, pin, platform, build):
    digest = pin['archive_sha256']
    if not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('invalid digest')
    # Either filename is local. Do not download or extract any members.
    path = folder / (digest + '.zip')
    if not path.exists():
        path = folder / Path(urlsplit(pin['url']).path).name
    if path.is_symlink() or not path.is_file():
        raise ValueError('missing archive ' + digest)
    # Use the same installation roots as install-browsers.mjs. A matching
    # basename in another directory does not satisfy the installed file pin.
    if build == 'camoufox':
        root = ''
    elif platform == 'linux-arm64':
        root = 'chrome-linux/'
    else:
        prefix = 'chrome-' if build == 'chromium-full' else 'chrome-headless-shell-'
        root = prefix + ('win64/' if platform == 'win32-x64' else 'linux64/')
    if pin['executable'] not in pin['files']:
        raise ValueError('missing executable pin')
    expected = {root + name: value for name, value in pin['files'].items()}
    result = {}
    seen = set()
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('archive mismatch ' + digest)
        with zipfile.ZipFile(stream) as archive:
            for item in archive.infolist():
                name = item.filename
                notice = re.search(r'(?:^|/)(?:licen[cs]e|copying|notice|credits|copyright|third[_. -]party)(?:$|[. _-])',
                                   name, re.I)
                if not notice and name not in expected:
                    continue
                if name in seen or name != item.orig_filename or item.is_dir() or \
                        stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG):
                    raise ValueError('ambiguous or irregular member ' + name)
                seen.add(name)
                with archive.open(item) as member:
                    actual = hashlib.file_digest(member, 'sha256').hexdigest()
                if name in expected and expected[name] != actual:
                    raise ValueError('locked file mismatch ' + name)
                if notice:
                    result[name] = actual
    if missing := expected.keys() - seen:
        raise ValueError('missing locked files ' + str(sorted(missing)))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', type=Path, required=True)
    folder = parser.parse_args().archives
    rows = []
    for platform in ['linux-x64', 'win32-x64', 'linux-arm64']:
        raw = Path('browsers.lock.json' if platform == 'linux-x64' else 'browser-locks/' + platform + '.json').read_bytes()
        data = decode(raw)
        if data['platform'] != platform or set(data['builds']) != {'chromium-full', 'chromium-headless', 'camoufox'}:
            raise ValueError('unexpected builds')
        for build, pin in data['builds'].items():
            rows.append(dict(platform=platform, build=build, lock_sha256=hashlib.sha256(raw).hexdigest(),
                             sha256=pin['archive_sha256'], notices=inspect(folder, pin, platform, build)))
    if rows != decode(Path('docs/evidence/v01-browser-notices.json').read_bytes()):
        raise ValueError('browser notice inventory mismatch')
    print(json.dumps({'archives': len(rows), 'notices': sum(len(row['notices']) for row in rows)}))


if __name__ == '__main__':
    main()
