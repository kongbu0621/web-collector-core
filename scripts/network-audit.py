"""Unprivileged sample of the collector's own process tree, no packet bodies."""
import ipaddress
import json
import os
import platform
import sys
import tempfile
import time
from pathlib import Path
import psutil

from fixture_workload import WorkloadLog, complete_workload, workload, write_stdout

INTERVAL_NS = 25_000_000


def exit_identity(proc):
    # Linux /proc/<pid>/stat fields 1, 9 (PF_EXITING) and 22 (start time).
    # The command in parentheses may itself contain spaces and ')'.
    if sys.platform != 'linux':
        return None
    try:
        stat = Path(f'/proc/{proc.pid}/stat').read_bytes()
        if not stat.startswith(f'{proc.pid} ('.encode('ascii')):
            return None
        fields = stat.rsplit(b') ', 1)[1].split()
        birth, flags = int(fields[19]), int(fields[6])
        if birth > 0 and 0 <= flags <= 0xffffffff and flags & 0x04:
            return proc.pid, birth, flags
    except (OSError, IndexError, ValueError):
        pass
    return None


def retired_task(proc):
    # In Linux do_exit(), exit_files precedes exit_notify. A task that
    # already lost its entire file table has no sockets to enumerate.
    # Check its identity on both sides of /status. An ambiguous precheck
    # always takes the ordinary connection and denial path.
    identity = exit_identity(proc)
    if identity is None:
        return None
    pid, birth, flags = identity
    root = Path(f'/proc/{proc.pid}')
    try:
        status = dict(line.split(b':', 1) for line in (root / 'status').read_bytes().splitlines() if b':' in line)
        if (int(status[b'Pid']) == int(status[b'Tgid']) == pid and
                int(status[b'Threads']) == 1 and int(status[b'FDSize']) == 0 and
                exit_identity(proc) == identity and proc.is_running()):
            return dict(pid=pid, birth=birth, flags=flags, threads=1, fds=0, terminal=None)
    except (OSError, IndexError, ValueError, KeyError, psutil.AccessDenied, psutil.NoSuchProcess):
        pass
    return None


def terminal_state(proc):
    # A parent can reap the zombie between status() and is_running().
    # False also means PID reuse. Only an absent PID confirms removal.
    try:
        if proc.status() == psutil.STATUS_ZOMBIE:
            if proc.is_running():
                return 'zombie'
            if not psutil.pid_exists(proc.pid):
                return 'gone'
    except psutil.NoSuchProcess:
        return 'gone'
    return None


def consistent_terminal(previous, current, saw_zombie):
    # All confirmations run in sample order after the workload. A reaped
    # task cannot return, and a zombie still owns its PID until it is reaped.
    if previous['birth'] == current['birth']:
        return previous['terminal'] != 'gone' or current['terminal'] == 'gone'
    return previous['birth'] < current['birth'] and not saw_zombie


if sys.argv[1:]:
    raise SystemExit('Usage: python scripts/network-audit.py')

if not os.environ.get('COLLECTOR_TEST_BROWSER_MANIFEST'):
    raise SystemExit('Set COLLECTOR_TEST_BROWSER_MANIFEST first.')

detail = os.environ.get('COLLECTOR_AUDIT_DETAIL') == '1'
observations = []
with tempfile.TemporaryDirectory() as tmp:
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'TZ', 'SystemRoot', 'WINDIR',
           'COLLECTOR_TEST_BROWSER_MANIFEST', 'LD_LIBRARY_PATH') if k in os.environ}
    env.update(HOME=tmp, TMPDIR=tmp, TEMP=tmp, TMP=tmp, USERPROFILE=tmp)
    stdout = Path(tmp) / 'events.ndjson'
    started = time.monotonic_ns()
    with workload(stdout, smoke=True, env=env) as child:
        parent = psutil.Process(child.pid)
        last_live, samples, blocked = {}, 0, 0
        earliest_ns, intervals_ok = 0, True
        output_deadline_ns = None
        external = local = exited = 0
        retired_tasks = []
        running = child.poll() is None
        while running:
            before = local, external, blocked, exited
            live = set()
            closing = []
            retired = []
            try:
                processes = [parent] + parent.children(recursive=True)
            except psutil.NoSuchProcess:
                # The root can exit after the loop's poll. If it is still
                # running, losing the entire tree is an observation gap.
                if child.poll() is None:
                    blocked += 1
                processes = []
            except psutil.AccessDenied:
                # A missing subtree cannot count as a clean observation.
                blocked += 1
                processes = []
            for proc in processes:
                try:
                    if not proc.is_running() or proc.status() == psutil.STATUS_ZOMBIE:
                        exited += 1
                        continue
                    snapshot = retired_task(proc)
                    if snapshot is not None:
                        retired.append(snapshot)
                        retired_tasks.append((proc, snapshot, last_live.get(proc.pid)))
                        exited += 1
                        continue
                    # psutil 5 exposes the same per-process call as connections.
                    connections = getattr(proc, 'net_connections', None) or proc.connections
                    loopbacks = 0
                    for conn in connections(kind='inet'):
                        if not conn.raddr:
                            continue
                        address = ipaddress.ip_address(conn.raddr.ip)
                        address = getattr(address, 'ipv4_mapped', None) or address
                        if address.is_loopback:
                            loopbacks += 1
                        else:
                            external += 1
                    # Keep any observed external destination. Only credit a
                    # PID and its loopbacks if the same process is still live.
                    if proc.status() == psutil.STATUS_ZOMBIE or not proc.is_running():
                        exited += 1
                        continue
                    local += loopbacks
                    last_live[proc.pid] = samples
                    live.add(proc.pid)
                except psutil.NoSuchProcess:
                    exited += 1
                except psutil.AccessDenied:
                    # status() alone may describe a new owner of this PID.
                    try:
                        if terminal_state(proc):
                            exited += 1
                        elif exit_identity(proc) is not None and proc.is_running():
                            closing.append(proc)
                        else:
                            blocked += 1
                    except psutil.NoSuchProcess:
                        exited += 1
                    except psutil.AccessDenied:
                        blocked += 1
            sampled_ns = time.monotonic_ns() - started
            # Match the archive verifier even when detail logging is off.
            intervals_ok = intervals_ok and sampled_ns >= earliest_ns
            earliest_ns = sampled_ns + INTERVAL_NS
            time.sleep(INTERVAL_NS / 1_000_000_000)
            # A task can lose its file table during exit before becoming
            # a zombie. Never credit its sockets or extend the sample.
            confirmed = 0
            for proc in closing:
                try:
                    if terminal_state(proc):
                        confirmed += 1
                    else:
                        blocked += 1
                except psutil.AccessDenied:
                    blocked += 1
            exited += confirmed
            # A descendant can disappear during any read. Losing the parent
            # without a named retirement is only consistent at the last poll.
            running = child.poll() is None
            if child.pid not in live and blocked == before[2]:
                if running and not any(task['pid'] == child.pid for task in retired):
                    blocked += 1
                elif output_deadline_ns is None:
                    # The parent was already exiting or gone at the sample.
                    # Later confirmation and reaping cannot extend its log.
                    output_deadline_ns = sampled_ns
            samples += 1
            if detail:
                observations.append(dict(ns=sampled_ns, pids=sorted(live), retired=retired,
                                         closing=len(closing), confirmed=confirmed,
                                         local=local - before[0], external=external - before[1],
                                         denied=blocked - before[2], exited=exited - before[3]))
    observed_ns = time.monotonic_ns() - started
    # No grace period or extra socket samples. The workload has ended.
    # All pre-observed file-table releases also require terminal proof.
    last_retired, zombie_pids = {}, set()
    for proc, snapshot, live_before in retired_tasks:
        try:
            snapshot['terminal'] = terminal_state(proc)
        except psutil.AccessDenied:
            pass
        previous, prior_live = last_retired.get(proc.pid, (None, None))
        # A matching pair of snapshots brackets the same retired task.
        # A confirmed zombie also retained its PID through the last sample.
        same_task = previous is not None and previous['birth'] == snapshot['birth']
        # poll() has reaped this specific child before terminal checks.
        # It cannot remain a zombie, resume work or change identity.
        invalid_parent = proc is parent and (
            snapshot['terminal'] != 'gone' or last_live.get(proc.pid) != live_before
            or (previous is not None and not same_task))
        if (not snapshot['terminal']
                or invalid_parent
                or (previous and not consistent_terminal(previous, snapshot, proc.pid in zombie_pids))
                or (same_task and prior_live != live_before)
                or (snapshot['terminal'] == 'zombie' and last_live.get(proc.pid) != live_before)):
            blocked += 1
        if snapshot['terminal'] == 'zombie':
            zombie_pids.add(proc.pid)
        last_retired[proc.pid] = snapshot, live_before
    log = WorkloadLog(stdout)
    try:
        rows = log.read(final=True)
    except (OSError, ValueError, RecursionError):
        rows = []
    limit_ns = observed_ns if output_deadline_ns is None else min(output_deadline_ns, observed_ns)
    complete = complete_workload(rows, smoke=True, observed_ns=limit_ns)
    # The isolated CI run is replayed as Linux x64 with LF records and the
    # invoking Node version. Keep local smoke probes portable. On mismatch
    # retain counters, without copying a stream the verifier cannot read.
    if complete and 'COLLECTOR_AUDIT_NODE' in os.environ:
        start = rows[0]
        complete = (start['platform'] == 'linux' and start['arch'] == 'x64' and
                    start['versions']['node'] == os.environ['COLLECTOR_AUDIT_NODE'] and
                    b'\r' not in log.snapshot)
    pages = rows[1]['counts'] if complete else {}
    ok = (child.returncode == 0 and complete and intervals_ok and observed_ns >= earliest_ns and
          local > 0 and external == blocked == 0 and len(last_live) > 3)
    report = dict(status='PASS_SAMPLE' if ok else 'NOT_PASSED', platform=platform.platform(),
                  process_count=len(last_live), sample_count=samples, denied_live=blocked,
                  exited_observations=exited, loopback_observations=local,
                  external_observations=external, code=child.returncode, pages=pages,
                  vendor_credentials_injected=False,
                  limitations='Connected sockets sampled per process. Short-lived connections and unconnected UDP may be missed.')
    if detail:
        # Never copy a malformed child stream into the public CI artifact.
        report['detail'] = dict(root_pid=child.pid, observed_ns=observed_ns, samples=observations,
                                workload=log.snapshot.decode('utf-8') if complete else None)
    write_stdout((json.dumps(report) + '\n').encode('utf-8'))
    if not ok:
        raise SystemExit(1)
