"""Supervise the real fixture workload. Requires local Python 3 and psutil."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
import psutil

smoke = sys.argv[1:] == ['--smoke']
if not smoke and sys.argv[1:]:
    raise SystemExit("Usage: python scripts/observe-stability.py [--smoke]")
if not os.environ.get('COLLECTOR_TEST_BROWSER_MANIFEST'):
    raise SystemExit('Set COLLECTOR_TEST_BROWSER_MANIFEST first.')


def digest():
    names = ['scripts/observe-stability.py', 'scripts/stability.mjs', 'tests/fixture.mjs',
             'browsers.lock.json', 'package-lock.json', 'tsconfig.json']
    files = [Path(name) for name in names] + list(Path('src').rglob('*.ts')) + list(Path('dist').rglob('*.js'))
    values = {p.as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
    return hashlib.sha256(json.dumps(values, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


stream = []


def encode(record):
    return json.dumps(record, separators=(',', ':'))


def emit(record):
    line = encode(record)
    stream.append(line)
    print(line, flush=True)


def unique_fields(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError('Duplicate workload field')
    return row


def invalid_number(_):
    # The Node workload emits only integer counts, bytes and milliseconds.
    raise ValueError('Invalid workload number')


def verified(folder, result):
    # Check the exact candidate stream before printing its success row.
    data = ('\n'.join([*stream, encode(result)]) + '\n').encode('utf-8')
    candidate = Path(folder) / 'candidate.ndjson'
    candidate.write_bytes(data)
    check = subprocess.run(['node', 'scripts/verify-stability.mjs', str(candidate)], stdout=subprocess.PIPE)
    if check.returncode:
        return False
    try:
        report = json.loads(check.stdout, object_pairs_hook=unique_fields, parse_constant=invalid_number)
    except ValueError:
        return False
    return (isinstance(report, dict) and report.get('structural_checks') == 'PASS'
            and report.get('sha256') == hashlib.sha256(data).hexdigest())


def positive_int(value):
    # JSON true compares equal to 1 in Python. Node also needs exact integers.
    return type(value) is int and 0 < value < 2**53


def complete_workload(rows):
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
    if smoke and len(rounds) != 1:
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
            and end['elapsed_ms'] >= elapsed_ms)


def sample(root, seen, cpu_history, last, now):
    try:
        children = [root] + root.children(recursive=True)
    except psutil.NoSuchProcess:
        children = []
    current, cpu, rss = set(), 0.0, 0
    for proc in children:
        try:
            key = (proc.pid, proc.create_time())
            # Keep the identity even if the first observation is a zombie.
            # Exclude it from live resource totals but recheck it after exit.
            seen[key] = proc
            if key in current or proc.status() == psutil.STATUS_ZOMBIE:
                continue
            previous, since = cpu_history.setdefault(key, (0, last))
            times = proc.cpu_times()
            memory = proc.memory_info().rss
        except psutil.NoSuchProcess:
            continue
        # Commit only a complete reading. A process may be absent from a
        # snapshot, so divide its increment by its own elapsed interval.
        current.add(key)
        rss += memory
        total = times.user + times.system
        if total >= previous:
            cpu += (total - previous) / (now - since)
            cpu_history[key] = (total, now)
    return rss, len(current), round(cpu * 100, 2)


cpu = platform.processor()
if not cpu and Path('/proc/cpuinfo').exists():
    cpu = next((s.split(':')[-1].strip() for s in Path('/proc/cpuinfo').read_text().splitlines()
                if s.startswith('model name')), platform.machine())
initial = digest()
emit(dict(type='environment', utc=datetime.now(timezone.utc).isoformat(), smoke=smoke, inputs=initial,
          os=platform.platform(), machine=platform.machine(), cpu=cpu,
          logical_cpus=psutil.cpu_count(), memory_bytes=psutil.virtual_memory().total,
          psutil=psutil.__version__, sample_seconds=0.5))
with tempfile.TemporaryDirectory() as folder:
    output = Path(folder) / 'workload.ndjson'
    start = last = time.monotonic()
    seen, cpu_history = {}, {}
    peaks, window, samples = [0, 0, 0], [0, 0, 0], 0
    with output.open('w') as out:
        child = subprocess.Popen(['node', 'scripts/stability.mjs', *sys.argv[1:]], stdout=out)
        try:
            root = psutil.Process(child.pid)
            while child.poll() is None:
                time.sleep(0.5)
                now = time.monotonic()
                values = sample(root, seen, cpu_history, last, now)
                last = now
                samples += 1
                peaks = list(map(max, peaks, values))
                window = list(map(max, window, values))
                if samples % 120 == 0:
                    rounds_done = output.read_bytes().count(b'"type":"round"')
                    emit(dict(type='window', rounds_completed=rounds_done, elapsed_s=round(now-start, 2), peak_rss=window[0],
                              peak_processes=window[1], peak_cpu_pct=window[2]))
                    window = [0, 0, 0]
        finally:
            # A sampling or output failure must not leave the workload running.
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
    elapsed = time.monotonic() - start
    # Reject ambiguous data before re-encoding it for the independent checker.
    rows = [json.loads(line, object_pairs_hook=unique_fields, parse_float=invalid_number,
                       parse_constant=invalid_number) for line in output.read_text(encoding='utf-8').splitlines()]
    for row in rows:
        emit(row)
    time.sleep(2)
    alive, zombies = 0, 0
    for proc in seen.values():
        try:
            if proc.is_running():
                if proc.status() == psutil.STATUS_ZOMBIE:
                    zombies += 1
                else:
                    alive += 1
        except psutil.NoSuchProcess:
            pass
    complete = complete_workload(rows)
    eligible = (complete and not smoke and elapsed >= 7200
                and rows[-2]['elapsed_ms'] >= 7200000 and rows[-2]['pages'] >= 200)
    unchanged = initial == digest()
    ok = child.returncode == 0 and not alive and not zombies and unchanged and complete and (smoke or eligible)
    result = dict(type='resources', elapsed_s=round(elapsed, 2), samples=samples, peak_rss=peaks[0],
                  peak_processes=peaks[1], peak_cpu_pct=peaks[2], observed_processes=len(seen),
                  surviving=alive, zombies=zombies, exit_code=child.returncode, smoke=smoke,
                  duration_and_pages_met=eligible, inputs_unchanged=unchanged, checks_ok=ok)
    if ok and not smoke:
        result['checks_ok'] = verified(folder, result)
    emit(result)
    if not result['checks_ok']:
        raise SystemExit(1)
