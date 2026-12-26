"""Verify the nine browser archives and their notice inventory, offline."""
import argparse
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
import zipfile


def unique(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError('duplicate field')
    return row


def read(file):
    return json.loads(Path(file).read_bytes().decode('utf-8'), object_pairs_hook=unique)


def inspect(folder, pin):
    digest = pin['archive_sha256']
    if not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('invalid digest')
    # Either filename is local. Do not download or extract any members.
    path = folder / (digest + '.zip')
    if not path.exists():
        path = folder / Path(urlsplit(pin['url']).path).name
    if path.is_symlink() or not path.is_file():
        raise ValueError('missing archive ' + digest)
    result = {}
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('archive mismatch ' + digest)
        with zipfile.ZipFile(stream) as archive:
            for item in archive.infolist():
                if not re.search(r'(?:^|/)(?:licen[cs]e|copying|notice|credits|copyright|third[_. -]party)(?:$|[. _-])',
                                 item.filename, re.I):
                    continue
                if item.filename in result:
                    raise ValueError('ambiguous notice')
                with archive.open(item) as member:
                    result[item.filename] = hashlib.file_digest(member, 'sha256').hexdigest()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', type=Path, required=True)
    folder = parser.parse_args().archives
    rows = []
    for platform in ['linux-x64', 'win32-x64', 'linux-arm64']:
        data = read('browsers.lock.json' if platform == 'linux-x64' else 'browser-locks/' + platform + '.json')
        if data['platform'] != platform or set(data['builds']) != {'chromium-full', 'chromium-headless', 'camoufox'}:
            raise ValueError('unexpected builds')
        for build, pin in data['builds'].items():
            rows.append(dict(platform=platform, build=build, sha256=pin['archive_sha256'], notices=inspect(folder, pin)))
    if rows != read('docs/evidence/v01-browser-notices.json'):
        raise ValueError('browser notice inventory mismatch')
    print(json.dumps({'archives': len(rows), 'notices': sum(len(row['notices']) for row in rows)}))


if __name__ == '__main__':
    main()
