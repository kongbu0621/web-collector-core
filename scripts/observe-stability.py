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
from decimal import Decimal, InvalidOperation
from statistics import median
import psutil

from fixture_workload import WorkloadLog, complete_workload, invalid_number, unique_fields, workload, write_stdout

smoke = sys.argv[1:] == ['--smoke']
if not smoke and sys.argv[1:]:
    raise SystemExit("Usage: python scripts/observe-stability.py [--smoke]")
if not os.environ.get('COLLECTOR_TEST_BROWSER_MANIFEST'):
    raise SystemExit('Set COLLECTOR_TEST_BROWSER_MANIFEST first.')


def digest():
    names = ['scripts/observe-stability.py', 'scripts/fixture_workload.py', 'scripts/stability.mjs',
             'scripts/verify-stability.mjs', 'scripts/install-browsers.mjs', 'tests/fixture.mjs',
             'browsers.lock.json', 'package.json', 'package-lock.json', 'tsconfig.json']
    files = [Path(name) for name in names] + list(Path('src').rglob('*.ts')) + list(Path('dist').rglob('*.js'))
    values = {p.as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
    return hashlib.sha256(json.dumps(values, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


stream = []


def encode(record):
    return (json.dumps(record, separators=(',', ':')) + '\n').encode('utf-8')


def emit(record):
    line = encode(record)
    write_stdout(line)
    stream.append(line)


def trend(rows, metric):
    quarter = len(rows) // 4
    return dict(quarter_samples=quarter,
                first_median=median(row[metric] for row in rows[:quarter]),
                last_median=median(row[metric] for row in rows[-quarter:]))


def matches(actual, expected, field=None):
    if isinstance(expected, dict):
        return (isinstance(actual, dict) and actual.keys() == expected.keys()
                and all(matches(actual[key], value, key) for key, value in expected.items()))
    # Python would otherwise equate a false flag with an exit code of zero.
    if isinstance(expected, bool) or isinstance(actual, bool):
        return actual is expected
    # Decimal('12.0') compares equal to 12. Counts must be integer tokens
    # even when a decimal or exponent would have the same numeric value.
    if type(expected) is int and field not in ('elapsed_s', 'peak_cpu_pct', 'first_median', 'last_median'):
        return type(actual) is int and actual == expected
    if isinstance(expected, float):
        expected = Decimal(str(expected))
    return actual == expected


def report_matches(report, data):
    if not isinstance(report, dict):
        return False
    limits = report.get('limits')
    if not isinstance(limits, str) or not limits.strip():
        return False
    # Derive the expected summary from the exact lines sent to Node.
    rows = [json.loads(line) for line in data.splitlines()]
    windows = [row for row in rows if row['type'] == 'window']
    rounds = [row for row in rows if row['type'] == 'round']
    if min(len(windows), len(rounds)) < 4:
        return False
    end = rows[-2]
    return matches(report, dict(
        structural_checks='PASS', sha256=hashlib.sha256(data).hexdigest(), limits=limits,
        rounds=len(rounds), pages=end['pages'], elapsed_ms=end['elapsed_ms'],
        per_backend=4 * len(rounds), resources=rows[-1], node_rss=trend(rounds, 'node_rss'),
        window_rss=trend(windows, 'peak_rss'), window_processes=trend(windows, 'peak_processes')))


def verified(folder, result):
    # Check the exact candidate stream before printing its success row.
    data = b''.join([*stream, encode(result)])
    candidate = Path(folder) / 'candidate.ndjson'
    candidate.write_bytes(data)
    check = subprocess.run(['node', 'scripts/verify-stability.mjs', str(candidate)], stdout=subprocess.PIPE)
    if check.returncode:
        return False
    try:
        report = json.loads(check.stdout.decode('utf-8'), object_pairs_hook=unique_fields,
                            parse_float=Decimal, parse_constant=invalid_number)
        return candidate.read_bytes() == data and report_matches(report, data)
    except (OSError, ValueError, InvalidOperation):
        return False


def inputs_unchanged(initial):
    try:
        return digest() == initial
    except OSError:
        return False


def sample(root, seen, cpu_history, last, now, details=None):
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
            if details is not None:
                try:
                    descriptors = proc.num_fds()
                except psutil.AccessDenied:
                    # A task can drop its descriptors before becoming a zombie.
                    # Require the same process to be exiting in this sample.
                    try:
                        stat = Path(f'/proc/{proc.pid}/stat').read_bytes().rsplit(b') ', 1)[1].split()
                    except FileNotFoundError:
                        continue
                    if (int(stat[6]) & 0x04) or not proc.is_running():
                        continue
                    raise
            # Linux can still return CPU times and zero RSS after exit.
            # is_running() checks PID reuse but is also true for zombies.
            if proc.status() == psutil.STATUS_ZOMBIE or not proc.is_running():
                continue
        except psutil.NoSuchProcess:
            continue
        # Commit only a complete reading. A process may be absent from a
        # snapshot, so divide its increment by its own elapsed interval.
        current.add(key)
        rss += memory
        total = times.user + times.system
        if details is not None:
            if total < previous:
                raise ValueError('CPU accounting went backwards')
            details.append([key[0], round(key[1] * 1e6), memory, descriptors, round(total * 1e6)])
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
archive = os.environ.get('COLLECTOR_STABILITY_EVIDENCE')
with tempfile.TemporaryDirectory() as folder, (
        (Path(archive) / 'samples.ndjson').open('xb') if archive else open(os.devnull, 'wb')) as raw:
    output = Path(folder) / 'workload.ndjson'
    log = WorkloadLog(output)
    start = time.monotonic_ns()
    last = 0.0
    seen, cpu_history = {}, {}
    peaks, window, samples = [0, 0, 0], [0, 0, 0], 0
    with workload(output, smoke=smoke) as child:
        root = psutil.Process(child.pid)
        while child.poll() is None:
            time.sleep(0.5)
            at = time.monotonic_ns() - start
            now = at / 1e9
            if archive:
                details = []
                prior = len(seen)
                values = sample(root, seen, cpu_history, last, now, details)
                raw.write(encode(dict(index=samples, at=at, root=root.pid, processes=details,
                                      new=[[pid, round(born * 1e6)] for pid, born in list(seen)[prior:]],
                                      rss=values[0], count=values[1], cpu=round(values[2] * 100))))
                raw.flush()
            else:
                values = sample(root, seen, cpu_history, last, now)
            last = now
            samples += 1
            peaks = list(map(max, peaks, values))
            window = list(map(max, window, values))
            if samples % 120 == 0:
                rounds_done = sum(isinstance(row, dict) and row.get('type') == 'round'
                                  for row in log.read(final=False))
                emit(dict(type='window', rounds_completed=rounds_done, elapsed_s=round(now, 2), peak_rss=window[0],
                          peak_processes=window[1], peak_cpu_pct=window[2]))
                window = [0, 0, 0]
    observed_ns = time.monotonic_ns() - start
    elapsed = observed_ns / 1e9
    # Reject ambiguous data before re-encoding it for the independent checker.
    rows = log.read(final=True)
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
    if archive:
        raw.write(encode(dict(observed_ns=observed_ns, checked_ns=time.monotonic_ns() - start,
                              observed=len(seen), alive=alive, zombies=zombies, exit_code=child.returncode)))
    complete = complete_workload(rows, smoke=smoke, observed_ns=observed_ns)
    eligible = (complete and not smoke and elapsed >= 7200
                and rows[-2]['elapsed_ms'] >= 7200000 and rows[-2]['pages'] >= 200)
    unchanged = inputs_unchanged(initial)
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
        passed = verified(folder, result)
        result['inputs_unchanged'] = inputs_unchanged(initial)
        result['checks_ok'] = passed and result['inputs_unchanged']
    emit(result)
    if not result['checks_ok']:
        raise SystemExit(1)
