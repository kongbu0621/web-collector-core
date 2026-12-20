"""Drive the real observer with an in-memory clock, child and process table.

The offline checker remains real. Return only the outcome of the control,
never a synthetic stream as evidence of a long run.
"""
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
smoke = case.startswith('smoke')
control = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
archive = [json.loads(line) for line in Path('docs/evidence/s57-stability.ndjson').read_bytes().splitlines()]
start = next(r for r in archive if r['type'] == 'start')
rounds = [r for r in archive if r['type'] == 'round']
if smoke:
    rounds = rounds[:1]
start['smoke'] = smoke
start.update(control.get('start', {}))
if case == 'version':
    start['versions']['sax'] = 'unavailable'
if case == 'platform':
    start['arch'] = 'unavailable'
rounds[-1]['elapsed_ms'] = 100 if smoke else 7200000 + {'early': -1, 'late': 1}.get(case, 0)
end = dict(type='end', rounds=len(rounds), pages=rounds[-1]['pages'],
           elapsed_ms=200 if smoke else 7200010, smoke=smoke)
if case.startswith('smoke-cpu-'):
    end['elapsed_ms'] = 2500
if case == 'smoke-round-bool':
    rounds[0]['rounds'] = True
if case == 'smoke-end-bool':
    end['rounds'] = True
if case == 'smoke-peak':
    rounds[0]['peak'] = 2
if case == 'smoke-peak-bool':
    rounds[0]['peak'] = True
if case == 'smoke-rss':
    rounds[0]['node_rss'] = 0
if case == 'smoke-rss-missing':
    del rounds[0]['node_rss']
if case == 'smoke-limits':
    start['limits']['per_origin_concurrency'] = True
if case == 'smoke-start':
    del start['versions']
if case == 'smoke-extra':
    end['failure'] = True
now = 0
actions = []


class Child:
    pid = 10
    returncode = 0

    def __init__(self, args, stdout):
        global child
        child = self
        self.out = stdout
        self.write(start)

    def write(self, row):
        # Changing the report must not change when poll() sees the exit.
        if row['type'] == 'end' and 'end_ms' in control:
            row = dict(row, elapsed_ms=control['end_ms'])
        text = json.dumps(row, separators=(',', ':'))
        if row['type'] == 'round' and row['rounds'] == 1:
            if case in ('duplicate', 'smoke-duplicate'):
                text = text.replace('"http":4', '"http":0,"http":4')
            if case == 'rounded':
                text = text.replace('"pages":12', '"pages":12.00000000000000001')
            if case in ('missing', 'smoke-missing'):
                return
            if case == 'failure':
                self.write({'type': 'failure', 'code': 'STORAGE_ERROR'})
        separator = '\r\n' if case.endswith('-crlf') else '\n'
        if case.endswith('-truncated') and row['type'] == 'end':
            separator = ''
        if case.endswith('-unicode-lines'):
            separator = '\u2028'
        self.out.write(text + separator)
        self.out.flush()

    def poll(self):
        return self.returncode if now >= end['elapsed_ms'] else None

    def terminate(self):
        actions.append('terminate')

    def kill(self):
        actions.append('kill')

    def wait(self, timeout=None):
        actions.append('wait')
        if case == 'timeout' and timeout:
            raise subprocess.TimeoutExpired('workload', timeout)


def monotonic_ns():
    return 123_456_789_000 + now * 1_000_000 + (control.get('extra_ns', 0) if now else 0)


def sleep(seconds):
    global now
    delay = 1000 if case == 'smoke-cpu-delay' and now == 1000 else 0
    now += int(seconds * 1000) + delay
    while rounds and now >= rounds[0]['elapsed_ms']:
        child.write(rounds.pop(0))
    if now >= end['elapsed_ms'] and now - int(seconds * 1000) < end['elapsed_ms']:
        child.write(end)


class Process:
    def __init__(self, pid):
        self.pid = pid

    def children(self, recursive):
        if case == 'smoke-gone':
            raise ProcessLookupError()
        if case == 'smoke-root-only':
            return []
        if case in ('denied', 'timeout'):
            raise PermissionError('simulated sampling interruption')
        if case in ('zombie', 'smoke-zombie', 'reaped', 'became-zombie'):
            return [Process(11), Process(12)]
        if case == 'cpu-window' and now == 60000:
            return []
        if case in ('smoke-cpu-gap', 'smoke-cpu-delay', 'smoke-cpu-reuse') and now == 1000:
            return []
        if case == 'smoke-cpu-duplicate':
            return [Process(11), Process(11)]
        return [Process(11)]

    def create_time(self):
        if case == 'smoke-cpu-reuse' and self.pid == 11 and now > 1000:
            return 99
        return self.pid

    def status(self):
        if case == 'smoke-all-zombies':
            return 'zombie'
        if self.pid == 12 and (case != 'became-zombie' or now > 1000):
            return 'zombie'
        return 'running'

    def cpu_times(self):
        if case == 'smoke-idle':
            return SimpleNamespace(user=0, system=0)
        if self.pid == 11:
            if case == 'smoke-cpu-reuse':
                return SimpleNamespace(user=0.1 if now <= 1000 else 0.4, system=0)
            if case == 'smoke-cpu-regress':
                return SimpleNamespace(user=[0.1, 0.2, 0, 0.3, 0.4][now // 500 - 1], system=0)
            if case == 'smoke-cpu-partial' and now == 1000:
                return SimpleNamespace(user=1, system=0)
            if case == 'smoke-cpu-parallel':
                return SimpleNamespace(user=now / 1000, system=now / 2000)
        return SimpleNamespace(user=now / 10000, system=0)

    def memory_info(self):
        if case == 'smoke-no-readings':
            raise ProcessLookupError()
        if case == 'smoke-zero-rss':
            return SimpleNamespace(rss=0)
        if case == 'smoke-cpu-partial' and self.pid == 11 and now == 1000:
            raise ProcessLookupError()
        return SimpleNamespace(rss=1024)

    def is_running(self):
        return self.pid == 12 and case != 'reaped'


def check(*args, **kwargs):
    actions.append('verify')
    result = subprocess.run(*args, stderr=subprocess.PIPE, **kwargs)
    if case.startswith('report-'):
        assert result.returncode == 0
        report = json.loads(result.stdout)
        if case == 'report-wrong':
            report['sha256'] = '0' * 64
        if case == 'report-rejected':
            report['structural_checks'] = 'FAIL'
        if case == 'report-minimal':
            report = {key: report[key] for key in ('structural_checks', 'sha256')}
        if case == 'report-edit':
            item = report
            for key in control['path'][:-1]:
                item = item[key]
            key = control['path'][-1]
            if control.get('as_float'):
                item[key] = float(item[key])
            elif control.get('remove'):
                del item[key]
            elif 'value' in control:
                item[key] = control['value']
            else:
                item[key] += 1
        if case in ('report-changed', 'report-removed'):
            candidate = Path(args[0][-1])
            if case == 'report-removed':
                candidate.unlink()
            else:
                candidate.write_bytes(candidate.read_bytes() + b'\n')
        text = json.dumps(report, sort_keys=case == 'report-sorted')
        if case == 'report-rounded':
            text = text.replace('"pages": 420', '"pages": 420.00000000000000001')
        if case == 'report-duplicate':
            text = text.replace('"pages": 420', '"pages": 419, "pages": 420')
        result.stdout = b'' if case == 'report-empty' else text.encode('utf-16' if case == 'report-utf16' else 'utf-8')
    return result


read_bytes = Path.read_bytes


def observed_bytes(path):
    # Change only what the observer reads after verification, never the checkout.
    if case == 'late-input' and actions == ['verify'] and path.as_posix() == control['file']:
        if control.get('remove'):
            raise FileNotFoundError(path)
        return read_bytes(path) + b'\n'
    return read_bytes(path)


psutil = SimpleNamespace(Process=Process, STATUS_ZOMBIE='zombie', NoSuchProcess=ProcessLookupError,
                         virtual_memory=lambda: SimpleNamespace(total=1000000), cpu_count=lambda: 2, __version__='test')
processes = SimpleNamespace(Popen=Child, run=check, PIPE=subprocess.PIPE, TimeoutExpired=subprocess.TimeoutExpired)
output = io.StringIO()
status = 0
with (patch.dict(sys.modules, psutil=psutil, subprocess=processes),
      patch.object(Path, 'read_bytes', observed_bytes),
      patch.object(sys, 'path', [str(Path('scripts').resolve()), *sys.path]),
      patch.dict(os.environ, COLLECTOR_TEST_BROWSER_MANIFEST='test-only'),
      patch.object(sys, 'argv', ['scripts/observe-stability.py'] + (['--smoke'] if smoke else [])),
      patch.object(platform, 'processor', lambda: 'simulated'),
      patch.object(platform, 'platform', lambda: 'simulated'),
      patch('time.monotonic', lambda: monotonic_ns() / 1e9), patch('time.monotonic_ns', monotonic_ns),
      patch('time.sleep', sleep),
      contextlib.redirect_stdout(output)):
    try:
        runpy.run_path('scripts/observe-stability.py', run_name='__main__')
    except SystemExit as exc:
        status = exc.code
    except (ValueError, PermissionError) as exc:
        status = type(exc).__name__
rows = [json.loads(line) for line in output.getvalue().splitlines()]
summary = rows[-1] if rows[-1]['type'] == 'resources' else {}
print(json.dumps(dict(status=status, actions=actions, ok=summary.get('checks_ok'),
                      unchanged=summary.get('inputs_unchanged'),
                      rss=summary.get('peak_rss'),
                      eligible=summary.get('duration_and_pages_met'), zombies=summary.get('zombies'),
                      cpu=summary.get('peak_cpu_pct'), windows=[r['peak_cpu_pct'] for r in rows if r['type'] == 'window'],
                      peak=summary.get('peak_processes'), seen=summary.get('observed_processes'))))
