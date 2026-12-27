"""Keep orphan descendants in scope across browser restarts and process groups."""
import ctypes
import json
import os
import signal
import subprocess
import sys
import time


def supervise(command, grace_ns=2_000_000_000):
    # Dedicated process. Never install this in the collector or the test runner.
    libc = ctypes.CDLL(None, use_errno=True)
    enabled = ctypes.c_int()
    if (libc.prctl(36, 1, 0, 0, 0) or  # PR_SET_CHILD_SUBREAPER
            libc.prctl(37, ctypes.byref(enabled), 0, 0, 0) or enabled.value != 1):
        raise RuntimeError('Cannot supervise orphan processes')
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    started = time.monotonic_ns()
    children = []
    with subprocess.Popen(command, stdout=sys.stderr, stdin=subprocess.DEVNULL) as worker:
        # This is the sole waiter, including for the worker itself.
        while worker.returncode is None:
            pid, status = os.waitpid(-1, 0)
            if pid == worker.pid:
                worker.returncode = os.waitstatus_to_exitcode(status)
                ended = time.monotonic_ns()
            else:
                children.append([pid, time.monotonic_ns() - started, os.waitstatus_to_exitcode(status)])
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                empty = True
                break
            if pid:
                children.append([pid, time.monotonic_ns() - started, os.waitstatus_to_exitcode(status)])
            elif time.monotonic_ns() - ended >= grace_ns:
                empty = False
                break
            else:
                time.sleep(0.02)
    return dict(subreaper=True, worker=worker.pid, exit_code=worker.returncode,
                worker_ns=ended - started, checked_ns=time.monotonic_ns() - started,
                reaped=children, empty=empty)


if __name__ == '__main__':
    _, node, scratch, raw = sys.argv
    result = supervise([node, '.github/ci/stability-worker.mjs', scratch, raw])
    print(json.dumps(result, separators=(',', ':')))
    if not result['empty'] or result['exit_code']:
        raise SystemExit('Stability workload failed or left running descendants')
