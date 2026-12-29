"""Run only as PID 1 in fresh Linux network, PID and mount namespaces."""
import errno
import json
import os
import socket
import subprocess
import sys
import time


def counters():
    table = subprocess.check_output(['nft', '-j', 'list', 'table', 'inet', 'collector'])
    rows = [item['counter'] for item in json.loads(table)['nftables'] if 'counter' in item]
    return {row['name']: row['packets'] for row in rows}


def controls():
    # The namespace has only lo. Routes allow the output hook to observe
    # datagrams even when their destination is not a loopback address.
    for family, address in [(socket.AF_INET, '192.0.2.1'), (socket.AF_INET6, '2001:db8::1')]:
        with socket.socket(family, socket.SOCK_DGRAM) as sock:
            try:
                sock.sendto(b'control', (address, 9))
            except OSError as error:
                if error.errno != errno.EPERM:
                    raise


def main():
    parent, uid, gid, path, manifest, node = sys.argv[1:]
    current = os.readlink('/proc/self/ns/net')
    if (os.getpid() != 1 or parent == current or int(uid) <= 0 or int(gid) <= 0
            or socket.if_nameindex() != [(1, 'lo')]):
        raise SystemExit('A fresh isolated namespace and non-root workload are required')

    subprocess.run(['ip', 'link', 'set', 'lo', 'up'], check=True)
    subprocess.run(['ip', 'route', 'add', 'default', 'dev', 'lo', 'src', '127.0.0.1'], check=True)
    subprocess.run(['ip', '-6', 'route', 'add', 'default', 'dev', 'lo', 'src', '::1'], check=True)
    subprocess.run(['nft', '-f', '-'], check=True, text=True, input="""
table inet collector {
    counter local_packets { }
    counter off4 { }
    counter off6 { }
    chain output {
        type filter hook output priority 0; policy drop;
        oifname "lo" ip daddr 127.0.0.0/8 counter name local_packets accept
        oifname "lo" ip6 daddr ::1 counter name local_packets accept
        meta nfproto ipv4 counter name off4 drop
        meta nfproto ipv6 counter name off6 drop
    }
}
""")
    initial = counters()
    controls()
    before = counters()
    # Keep the observer and its entire process tree unprivileged. The
    # workload gets a temporary HOME and a second, narrower environment.
    env = dict(PATH=path, LANG='C.UTF-8', COLLECTOR_TEST_BROWSER_MANIFEST=manifest,
               COLLECTOR_AUDIT_DETAIL='1', COLLECTOR_AUDIT_NODE=node)
    started = time.monotonic_ns()
    child = subprocess.run(['setpriv', '--no-new-privs', '/usr/bin/python3', '-EsB',
                            'scripts/network-audit.py'], executable='/usr/bin/setpriv',
                           user=int(uid), group=int(gid), extra_groups=[], env=env,
                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=540)
    elapsed = time.monotonic_ns() - started
    # Orphans come to this PID. Include all their traffic until they
    # exit and reject survivors, even if the main command exited cleanly.
    deadline = time.monotonic() + 5
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break
        if not pid:
            if time.monotonic() >= deadline:
                raise SystemExit('Workload left running processes')
            time.sleep(0.05)
    after = counters()
    controls()
    final = counters()
    print(json.dumps(dict(parent=parent, namespace=current, interfaces=[n for _, n in socket.if_nameindex()],
                          uid=int(uid), elapsed_ns=elapsed, status=child.returncode,
                          counters=[initial, before, after, final], observer=child.stdout.decode('utf-8'))))


if __name__ == '__main__':
    main()
