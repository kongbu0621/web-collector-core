"""Shared supervision and output contract for the local A28/A29 workload."""
from contextlib import contextmanager
import json
from pathlib import Path
import re
import subprocess


@contextmanager
def workload(output, *, smoke, **options):
    command = ['node', 'scripts/stability.mjs']
    if smoke:
        command.append('--smoke')
    with output.open('w', encoding='utf-8', newline='\n') as out:
        child = subprocess.Popen(command, stdout=out, **options)
        try:
            yield child
        finally:
            # A sampling or output failure must not leave the workload running.
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


def unique_fields(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError('Duplicate workload field')
    return row


def invalid_number(_):
    # The Node workload emits only integer counts, bytes and milliseconds.
    raise ValueError('Invalid workload number')


def read_workload(output):
    # Split only on physical LF. A partial last row or a Unicode separator
    # must not turn a truncated child stream into a completed workload.
    rows = []
    with output.open('rb') as stream:
        for line in stream:
            if not line.endswith(b'\n'):
                raise ValueError('Incomplete workload row')
            rows.append(json.loads(line.decode('utf-8'), object_pairs_hook=unique_fields,
                                   parse_float=invalid_number, parse_constant=invalid_number))
    return rows


def positive_int(value):
    # JSON true compares equal to 1 in Python. Node also needs exact integers.
    return type(value) is int and 0 < value < 2**53


def read_lock(name):
    return json.loads(Path(name).read_text(encoding='utf-8-sig'), object_pairs_hook=unique_fields,
                      parse_constant=invalid_number)


def smoke_runtime(first):
    # Short probes do not run the long-run verifier. Check the same set
    # reported by versions(), including the two transitive dependencies.
    versions = first['versions']
    if not re.fullmatch(r'v24\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)', versions['node']):
        return False
    try:
        if first['platform'] + '-' + first['arch'] != read_lock('browsers.lock.json')['platform']:
            return False
        packages = read_lock('package-lock.json')['packages']
        expected = {'node': versions['node']}
        for name in ('@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio',
                     'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax'):
            expected[name] = packages['node_modules/' + name]['version']
        return versions == expected
    except (OSError, ValueError, KeyError, TypeError):
        return False


def complete_workload(rows, *, smoke, observed_ns):
    if len(rows) < 3 or not all(isinstance(row, dict) for row in rows):
        return False
    first, end = rows[0], rows[-1]
    if (first.keys() != {'type', 'smoke', 'limits', 'versions', 'platform', 'arch'}
            or end.keys() != {'type', 'smoke', 'rounds', 'pages', 'elapsed_ms'}
            or first['type'] != 'start' or end['type'] != 'end'
            or first['smoke'] is not smoke or end['smoke'] is not smoke):
        return False
    limits = first['limits']
    versions = first['versions']
    if (limits != dict(concurrency=3, per_origin_concurrency=1, max_browsers=2, max_total_attempts=12)
            or not all(positive_int(v) for v in limits.values())
            or not isinstance(versions, dict) or 'node' not in versions
            or not all(isinstance(v, str) and v.strip() for v in [first['platform'], first['arch'], *versions.values()])):
        return False
    rounds = rows[1:-1]
    if smoke and (len(rounds) != 1 or not smoke_runtime(first)):
        return False
    elapsed_ms = 0
    for index, row in enumerate(rounds, 1):
        if (row.keys() != {'type', 'rounds', 'pages', 'elapsed_ms', 'counts', 'peak', 'node_rss'}
                or not all(positive_int(row[k]) for k in ('rounds', 'pages', 'elapsed_ms', 'peak', 'node_rss'))
                or row['type'] != 'round' or row['rounds'] != index or row['pages'] != 12 * index
                or row['counts'] != dict(http=4, browser=4, stealth=4)
                or row['peak'] != 1 or row['elapsed_ms'] <= elapsed_ms):
            return False
        elapsed_ms = row['elapsed_ms']
    return (all(positive_int(end[k]) for k in ('rounds', 'pages', 'elapsed_ms'))
            and end['rounds'] == len(rounds) and end['pages'] == rounds[-1]['pages']
            and end['elapsed_ms'] >= elapsed_ms
            # Node uses Math.round. Bound it before rounding the observer
            # report to centiseconds or waiting for residual processes.
            and end['elapsed_ms'] <= (observed_ns + 500_000) // 1_000_000)
