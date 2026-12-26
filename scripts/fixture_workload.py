"""Shared supervision and output contract for the local A28/A29 workload."""
from contextlib import contextmanager
import json
import platform
from pathlib import Path
import re
import subprocess
import sys


def write_stdout(line):
    """Write a complete encoded record without text or newline conversion."""
    output = sys.stdout.buffer
    pending = memoryview(line)
    while pending:
        written = output.write(pending)
        if type(written) is not int or not 0 < written <= len(pending):
            raise OSError('Incomplete observer output')
        pending = pending[written:]
    output.flush()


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


class WorkloadLog:
    """Read complete rows from the same append-only child output at each window."""

    def __init__(self, output):
        self.output = output
        self._snapshot = b''
        self._offset = 0
        self._rows = []

    @property
    def snapshot(self):
        """Bytes already read and parsed, without reopening a mutable file."""
        return self._snapshot

    def read(self, *, final):
        data = self.output.read_bytes()
        if not data.startswith(self._snapshot):
            raise ValueError('Previously observed workload output changed')
        self._snapshot = data
        # A window may split a UTF-8 sequence or CRLF. Decode only after LF,
        # retaining the unfinished bytes for the next prefix check.
        while (end := data.find(b'\n', self._offset)) >= 0:
            line = data[self._offset:end].decode('utf-8')
            self._rows.append(json.loads(line, object_pairs_hook=unique_fields,
                                         parse_float=invalid_number, parse_constant=invalid_number))
            self._offset = end + 1
        if final and self._offset != len(data):
            raise ValueError('Incomplete workload row')
        return self._rows


def read_workload(output):
    return WorkloadLog(output).read(final=True)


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
        name = first['platform'] + '-' + first['arch']
        lock = 'browsers.lock.json'
        if name == 'linux-arm64':
            if sys.platform != 'linux' or platform.machine() != 'aarch64':
                return False
            lock = 'browser-locks/linux-arm64.json'
        if name != read_lock(lock)['platform']:
            return False
        packages = read_lock('package-lock.json')['packages']
        expected = {'node': versions['node']}
        for name in ('@crawlee/basic', '@crawlee/fs-storage', '@crawlee/fs-storage-native', 'impit', 'cheerio',
                     'zod', 'playwright', 'camoufox-js', 'better-sqlite3', 'tough-cookie', 'sax'):
            expected[name] = packages['node_modules/' + name]['version']
        return versions == expected
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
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
            # Node reports complete milliseconds. Compare against the raw
            # observation before rounding or waiting for residual processes.
            and end['elapsed_ms'] <= observed_ns // 1_000_000)
