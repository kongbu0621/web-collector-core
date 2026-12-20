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

from fixture_workload import complete_workload, invalid_number, read_workload, unique_fields, workload

smoke = sys.argv[1:] == ['--smoke']
if not smoke and sys.argv[1:]:
    raise SystemExit("Usage: python scripts/observe-stability.py [--smoke]")
if not os.environ.get('COLLECTOR_TEST_BROWSER_MANIFEST'):
    raise SystemExit('Set COLLECTOR_TEST_BROWSER_MANIFEST first.')


def digest():
    names = ['scripts/observe-stability.py', 'scripts/fixture_workload.py', 'scripts/stability.mjs',
             'tests/fixture.mjs', 'browsers.lock.json', 'package-lock.json', 'tsconfig.json']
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
    start = time.monotonic_ns()
    last = 0.0
    seen, cpu_history = {}, {}
    peaks, window, samples = [0, 0, 0], [0, 0, 0], 0
    with workload(output, smoke=smoke) as child:
        root = psutil.Process(child.pid)
        while child.poll() is None:
            time.sleep(0.5)
            now = (time.monotonic_ns() - start) / 1e9
            values = sample(root, seen, cpu_history, last, now)
            last = now
            samples += 1
            peaks = list(map(max, peaks, values))
            window = list(map(max, window, values))
            if samples % 120 == 0:
                rounds_done = output.read_bytes().count(b'"type":"round"')
                emit(dict(type='window', rounds_completed=rounds_done, elapsed_s=round(now, 2), peak_rss=window[0],
                          peak_processes=window[1], peak_cpu_pct=window[2]))
                window = [0, 0, 0]
    observed_ns = time.monotonic_ns() - start
    elapsed = observed_ns / 1e9
    # Reject ambiguous data before re-encoding it for the independent checker.
    rows = read_workload(output)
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
    complete = complete_workload(rows, smoke=smoke, observed_ns=observed_ns)
    eligible = (complete and not smoke and elapsed >= 7200
                and rows[-2]['elapsed_ms'] >= 7200000 and rows[-2]['pages'] >= 200)
    unchanged = initial == digest()
    # Even a short run needs a live resource reading. Seeing a PID or
    # waking up after the process exited does not measure its memory.
    measured = peaks[0] > 0 and peaks[1] > 0
    ok = (child.returncode == 0 and not alive and not zombies and unchanged
          and complete and measured and (smoke or eligible))
    result = dict(type='resources', elapsed_s=round(elapsed, 2), samples=samples, peak_rss=peaks[0],
                  peak_processes=peaks[1], peak_cpu_pct=peaks[2], observed_processes=len(seen),
                  surviving=alive, zombies=zombies, exit_code=child.returncode, smoke=smoke,
                  duration_and_pages_met=eligible, inputs_unchanged=unchanged, checks_ok=ok)
    if ok and not smoke:
        result['checks_ok'] = verified(folder, result)
    emit(result)
    if not result['checks_ok']:
        raise SystemExit(1)
