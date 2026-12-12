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


def emit(record):
    print(json.dumps(record, separators=(',', ':')), flush=True)


def sample(root, seen, previous, seconds):
    try:
        children = [root] + root.children(recursive=True)
    except psutil.NoSuchProcess:
        children = []
    current, cpu, rss, processes = {}, 0.0, 0, 0
    for proc in children:
        try:
            key = (proc.pid, proc.create_time())
            if key in current or proc.status() == psutil.STATUS_ZOMBIE:
                continue
            times = proc.cpu_times()
            current[key] = times.user + times.system
            seen[key] = proc
            cpu += max(0, current[key] - previous.get(key, 0))
            rss += proc.memory_info().rss
            processes += 1
        except psutil.NoSuchProcess:
            continue
    return current, (rss, processes, round(cpu * 100 / seconds, 2))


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
    seen, previous = {}, {}
    peaks, window, samples = [0, 0, 0], [0, 0, 0], 0
    with output.open('w') as out:
        child = subprocess.Popen(['node', 'scripts/stability.mjs', *sys.argv[1:]], stdout=out)
        root = psutil.Process(child.pid)
        while child.poll() is None:
            time.sleep(0.5)
            now = time.monotonic()
            previous, values = sample(root, seen, previous, now - last)
            last = now
            samples += 1
            peaks = list(map(max, peaks, values))
            window = list(map(max, window, values))
            if samples % 120 == 0:
                rounds_done = output.read_bytes().count(b'"type":"round"')
                emit(dict(type='window', rounds_completed=rounds_done, elapsed_s=round(now-start, 2), peak_rss=window[0],
                          peak_processes=window[1], peak_cpu_pct=window[2]))
                window = [0, 0, 0]
    elapsed = time.monotonic() - start
    rows = [json.loads(line) for line in output.read_text().splitlines()]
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
    end = rows[-1] if rows else {}
    eligible = (not smoke and elapsed >= 7200 and end.get('elapsed_ms', 0) >= 7200000
                and end.get('pages', 0) >= 200)
    ok = (child.returncode == 0 and end.get('type') == 'end' and not alive and not zombies
          and initial == digest() and (smoke or eligible))
    emit(dict(type='resources', elapsed_s=round(elapsed, 2), samples=samples, peak_rss=peaks[0],
              peak_processes=peaks[1], peak_cpu_pct=peaks[2], observed_processes=len(seen),
              surviving=alive, zombies=zombies, exit_code=child.returncode, smoke=smoke,
              duration_and_pages_met=eligible, inputs_unchanged=initial == digest(), checks_ok=ok))
    if not ok:
        raise SystemExit(1)
