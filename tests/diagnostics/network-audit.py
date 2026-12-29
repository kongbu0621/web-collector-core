"""Drive the A28 command with an in-memory workload and process table only."""
import contextlib
import io
import json
import os
from pathlib import Path
import platform
import runpy
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import patch

case = sys.argv[1]
control = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
archive = [json.loads(line) for line in Path('docs/evidence/s57-stability.ndjson').read_bytes().splitlines()]
start = next(row for row in archive if row['type'] == 'start')
start['smoke'] = True
start.update(control.get('start', {}))
one = next(row for row in archive if row['type'] == 'round')
one['elapsed_ms'] = 100
end = dict(type='end', rounds=1, pages=12, elapsed_ms=control.get('end_ms', 110), smoke=True)
rows = [start, one, end]
if case == 'counts-only':
    rows = [dict(type='round', counts=one['counts'])]
if case == 'no-start':
    rows.pop(0)
if case == 'no-end':
    rows.pop()
if case == 'extra-round':
    rows.insert(2, dict(one, rounds=2, pages=24, elapsed_ms=105))
    end.update(rounds=2, pages=24)
if case in ('failure', 'incomplete'):
    rows.insert(1, dict(type=case))
if case == 'limits':
    start['limits']['per_origin_concurrency'] = True
if case == 'not-smoke':
    start['smoke'] = end['smoke'] = False
if case == 'wrong-pages':
    end['pages'] = 11
if case == 'wrong-round':
    one['rounds'] = True
if case == 'wrong-counts':
    one['counts']['browser'] = 3
if case == 'regressed-clock':
    end['elapsed_ms'] = 99
if case == 'peak':
    one['peak'] = 2
if case == 'unexpected-field':
    end['extra'] = True
if case == 'empty':
    rows.clear()
lines = [json.dumps(row, separators=(',', ':')) for row in rows]
text = ''.join(line + '\n' for line in lines)
if case == 'duplicate':
    text = text.replace('"http":4', '"http":3,"http":4')
if case == 'rounded':
    text = text.replace('"http":4', '"http":4.00000000000000001')
if case == 'nonfinite':
    text = text.replace('"peak":1', '"peak":NaN')
if case == 'truncated':
    text = text.rstrip()
if case == 'blank':
    text += '\n'
if case == 'separators':
    text = text.replace('\n', '\u2028')
if case == 'crlf':
    text = text.replace('\n', '\r\n')
# Some Python builds can decode several thousand nested arrays.
deep = '[' * 20_000 + '0' + ']' * 20_000
if case == 'deep':
    text += deep + '\n'

read_bytes, read_text = Path.read_bytes, Path.read_text
exit_cases = {'exiting', 'exiting-gone', 'stuck-exit', 'lost-exit', 'reused-exit', 'reaped-exit',
              'reused-before-exit', 'wrong-pid', 'missing-birth'}


def workload_bytes(path):
    if (path.as_posix().startswith('/proc/10/') and case == 'parent-retired'
            and now // tick_ns in control.get('at', [1])):
        if path.name == 'status':
            return b'Pid: 10\nTgid: 10\nThreads: 1\nFDSize: 0\n'
        birth = control.get('births', [9001, 9001])[now // tick_ns]
        return f'10 (node) R 1 1 1 0 -1 4 0 0 0 0 0 0 0 0 0 0 1 0 {birth} 0 0'.encode()
    if path.as_posix().startswith('/proc/14/') and case.startswith('files-'):
        if path.name == 'status':
            size = 64 if case == 'files-live' else 0
            threads = 2 if case == 'files-threads' else 1
            return f'Pid: 14\nTgid: 14\nThreads: {threads}\nFDSize: {size}\n'.encode()
        flags = 4194304 if case == 'files-unmarked' else 4194316
        if case == 'files-sequence' and control['terminals'][now // tick_ns] == 'live':
            flags = 4194304
        if case == 'files-invalid-flags':
            flags = -1
        birth = control['births'][now // tick_ns] if case == 'files-sequence' else 9001
        return f'14 (a ) tricky) R 1 1 1 0 -1 {flags} 0 0 0 0 0 0 0 0 0 0 1 0 {birth} 0 0'.encode()
    if path.as_posix().startswith('/proc/'):
        if case == 'stat-error':
            raise PermissionError()
        pid = int(path.parent.name)
        flags = 4194316 if pid == 14 and case in exit_cases else 4194304
        if case == 'wrong-pid':
            pid += 1
        birth = 0 if case == 'missing-birth' else 9001
        return f'{pid} (a ) tricky) R 1 1 1 0 -1 {flags} 0 0 0 0 0 0 0 0 0 0 1 0 {birth} 0 0'.encode()
    if path.name == 'events.ndjson':
        if case == 'missing':
            raise FileNotFoundError()
        if case == 'unreadable':
            raise PermissionError()
    return read_bytes(path)


def lock_text(path, *args, **kwargs):
    if path.name == control.get('deep_lock'):
        return deep
    return read_text(path, *args, **kwargs)


actions = []
tree_missing = False
now = 0
tick_ns = 250_000_000
rounds = len(control['births']) if case == 'files-sequence' else 2


def sleep(seconds):
    global now
    assert seconds == 0.025
    # Two delayed samples, independent of the child's reported duration.
    now += tick_ns


def monotonic_ns():
    shift = control.get('extra_ns', 0) if now else 0
    if actions and not now:
        shift = control.get('first_ns', 0)
    if now == rounds * tick_ns:
        shift += control.get('tail_ns', 0)
    return 123_456_789_000 + now + shift


class Child:
    pid = 10
    returncode = None

    def __init__(self, args, stdout, env):
        assert args == ['node', 'scripts/stability.mjs', '--smoke']
        assert set(env) <= {'PATH', 'LANG', 'TZ', 'SystemRoot', 'WINDIR', 'COLLECTOR_TEST_BROWSER_MANIFEST',
                            'LD_LIBRARY_PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USERPROFILE'}
        assert env['HOME'] == env['TMPDIR'] == env['TEMP'] == env['TMP'] == env['USERPROFILE']
        actions.append('spawn')
        stdout.buffer.write(text.encode('utf-8') + (b'\xff' if case == 'encoding' else b''))
        stdout.flush()
        self.ticks = 0

    def poll(self):
        if case in ('tree-gap', 'tree-exit'):
            # A second poll during enumeration sees the same clock tick.
            if now >= 2 * tick_ns or (case == 'tree-exit' and tree_missing):
                self.returncode = 0
            return self.returncode
        self.ticks += 1
        if self.ticks > rounds:
            self.returncode = 7 if case == 'nonzero' else 0
        return self.returncode

    def terminate(self):
        actions.append('terminate')

    def kill(self):
        actions.append('kill')

    def wait(self, timeout=None):
        actions.append('wait')
        if timeout and case == 'timeout':
            raise subprocess.TimeoutExpired('node', timeout)
        self.returncode = -1


class Process:
    def __init__(self, pid):
        self.pid = pid
        self.denied = False
        self.denied_at = None
        self.after_read = False
        self.transition = control['transition'] if case == 'snapshot' and pid == 13 else None
        if case == 'files-sequence' and pid == 14:
            self.terminal = control['terminals'][now // tick_ns]
        if case == 'init-error':
            raise OSError('simulated process initialization error')
        if case == 'legacy':
            self.connections = self.read
        else:
            self.net_connections = self.read

    def children(self, recursive):
        global tree_missing
        assert recursive
        if (case == 'tree-gap' and now == 0) or (case == 'tree-exit' and now == tick_ns):
            tree_missing = True
            raise ProcessLookupError()
        if case == 'snapshot':
            return [Process(i) for i in range(11, 15 if control.get('extra') else 14)]
        if case in ('interrupt', 'timeout'):
            raise KeyboardInterrupt
        if case == 'tree-denied':
            raise PermissionError()
        return [Process(i) for i in range(11, 13 if case == 'too-few' else 15)]

    def status(self):
        if self.pid == Child.pid:
            if case == 'parent-retired' and now >= rounds * tick_ns:
                if control.get('terminal') == 'zombie':
                    return 'zombie'
                raise ProcessLookupError()
            if case == 'parent-gap' and now // tick_ns == control['at']:
                if control['state'] == 'zombie':
                    return 'zombie'
                if control['state'] == 'gone' or self.after_read:
                    raise ProcessLookupError()
        if self.after_read:
            if self.transition == 'zombie':
                return 'zombie'
            if self.transition == 'gone':
                raise ProcessLookupError()
            if self.transition == 'denied':
                raise PermissionError()
        if self.pid == 14:
            if case == 'files-sequence' and now >= rounds * tick_ns:
                if self.terminal == 'gone':
                    raise ProcessLookupError()
                return self.terminal
            if now >= 500_000_000 and case in ('files-dropped', 'files-invalid-flags', 'files-reaped', 'files-reused'):
                return 'zombie'
            if self.denied_at is not None and now > self.denied_at:
                if case == 'exiting-gone':
                    raise ProcessLookupError()
                if case in ('exiting', 'unmarked-exit', 'reused-exit', 'reaped-exit',
                            'reused-before-exit', 'wrong-pid', 'missing-birth'):
                    return 'zombie'
                if case == 'lost-exit':
                    raise PermissionError()
            if self.denied and case == 'gone':
                raise ProcessLookupError()
            if self.denied and case == 'status-denied':
                raise PermissionError()
            if case == 'zombie' or (self.denied and case in ('became-zombie', 'reused-zombie', 'reaped-zombie')):
                return 'zombie'
        return 'running'

    def is_running(self):
        if self.pid == 14 and now >= 500_000_000 and case in ('files-reaped', 'files-reused'):
            return False
        if self.denied_at is not None and (case in ('reused-zombie', 'reaped-zombie', 'reused-before-exit') or
                                           (case in ('reused-exit', 'reaped-exit') and now > self.denied_at)):
            return False
        return self.transition != 'stale' and not (self.after_read and self.transition == 'reused')

    def read(self, kind):
        assert kind == 'inet'
        if self.pid == Child.pid and case == 'parent-gap' and now // tick_ns == control['at']:
            self.after_read = True
        if self.transition == 'stale':
            raise AssertionError('Read after PID reuse')
        if case == 'snapshot':
            self.after_read = True
            if self.transition:
                addresses = control.get('addresses', ['127.0.0.1'])
            else:
                addresses = [] if control.get('only') else ['::1']
            return [SimpleNamespace(raddr=SimpleNamespace(ip=a)) for a in addresses]
        if self.pid == 14 and case.startswith('files-'):
            if case == 'files-sequence' and self.terminal == 'live':
                return [SimpleNamespace(raddr=SimpleNamespace(ip='127.0.0.1'))]
            raise PermissionError()
        if self.pid == 14 and (case in exit_cases or case in ('denied', 'gone', 'status-denied', 'became-zombie',
                                                             'unmarked-exit', 'stat-error', 'reused-zombie', 'reaped-zombie')):
            self.denied = True
            self.denied_at = now
            raise PermissionError()
        if case == 'no-loopback':
            return [SimpleNamespace(raddr=())]
        address = {'mapped': '::ffff:127.0.0.1', 'ipv6': '::1'}.get(case, '127.0.0.1')
        if self.pid == 14 and case == 'external':
            address = '192.0.2.1'
        return [SimpleNamespace(raddr=SimpleNamespace(ip=address))]


def pid_exists(pid):
    assert pid == 14
    return case not in ('reaped-zombie', 'reaped-exit', 'files-reaped')


psutil = SimpleNamespace(Process=Process, pid_exists=pid_exists, STATUS_ZOMBIE='zombie', NoSuchProcess=ProcessLookupError,
                         AccessDenied=PermissionError)
env = dict(COLLECTOR_TEST_BROWSER_MANIFEST='test-only', HTTPS_PROXY='unused', TEST_UNUSED='unused')
if control.get('detail'):
    env['COLLECTOR_AUDIT_DETAIL'] = '1'
if 'audit_node' in control:
    env['COLLECTOR_AUDIT_NODE'] = control['audit_node']
if case == 'empty-manifest':
    env['COLLECTOR_TEST_BROWSER_MANIFEST'] = ''
if case == 'no-manifest':
    del env['COLLECTOR_TEST_BROWSER_MANIFEST']


class Capture(io.BytesIO):
    flushed = False

    def write(self, data):
        self.flushed = False
        if 'size' in control:
            size = control['size']
            if size == 'oversize':
                return len(data) + 1
            if type(size) is not int or size <= 0:
                return size
            data = data[:size]
        return super().write(data)

    def flush(self):
        if control.get('flush_error') and not self.flushed:
            self.flushed = True
            raise OSError('simulated flush failure')
        self.flushed = True
        super().flush()


sink = Capture()
output = io.TextIOWrapper(sink, encoding=control.get('encoding', 'utf-8'),
                          newline=control.get('newline', '\n'), write_through=True)
status = 0
with (patch.dict(sys.modules, psutil=psutil), patch.dict(os.environ, env, clear=True),
      patch.object(sys, 'platform', 'linux'),
      patch.object(sys, 'path', [str(Path('scripts').resolve()), *sys.path]),
      patch.object(sys, 'argv', ['scripts/network-audit.py', *control.get('args', [])]),
      patch.object(Path, 'read_bytes', workload_bytes), patch.object(Path, 'read_text', lock_text),
      patch.object(subprocess, 'Popen', Child), patch('time.sleep', sleep),
      patch('time.monotonic_ns', monotonic_ns),
      patch.object(platform, 'platform', lambda: 'simulated'), contextlib.redirect_stdout(output)):
    try:
        runpy.run_path('scripts/network-audit.py', run_name='__main__')
    except SystemExit as exc:
        status = exc.code if isinstance(exc.code, int) else 'usage'
    except (OSError, KeyboardInterrupt, ValueError, AttributeError, AssertionError, RecursionError) as exc:
        status = type(exc).__name__
raw = sink.getvalue()
try:
    report = json.loads(raw.decode('utf-8')) if raw else None
except ValueError:
    report = None
canonical = bool(report) and raw == (json.dumps(report) + '\n').encode('utf-8')
print(json.dumps(dict(status=status, actions=actions, report=report, canonical=canonical, flushed=sink.flushed)))
