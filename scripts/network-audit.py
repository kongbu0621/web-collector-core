"""Unprivileged sample of the collector's own process tree, no packet bodies."""
import ipaddress
import json
import os
import platform
import subprocess
import tempfile
import time
from pathlib import Path
import psutil

with tempfile.TemporaryDirectory() as tmp:
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'TZ', 'SystemRoot', 'WINDIR',
           'COLLECTOR_TEST_BROWSER_MANIFEST', 'LD_LIBRARY_PATH') if k in os.environ}
    env.update(HOME=tmp, TMPDIR=tmp, TEMP=tmp, TMP=tmp, USERPROFILE=tmp)
    assert 'COLLECTOR_TEST_BROWSER_MANIFEST' in env
    stdout = Path(tmp) / 'events.ndjson'
    with stdout.open('w') as handle:
        child = subprocess.Popen(['node', 'scripts/stability.mjs', '--smoke'], stdout=handle, env=env)
        parent = psutil.Process(child.pid)
        seen, samples, blocked = set(), 0, 0
        external = local = exited = 0
        while child.poll() is None:
            try:
                processes = [parent] + parent.children(recursive=True)
            except psutil.NoSuchProcess:
                continue
            for proc in processes:
                try:
                    if proc.status() == psutil.STATUS_ZOMBIE:
                        exited += 1
                        continue
                    for conn in proc.net_connections(kind='inet'):
                        if not conn.raddr:
                            continue
                        address = ipaddress.ip_address(conn.raddr.ip)
                        address = getattr(address, 'ipv4_mapped', None) or address
                        if address.is_loopback:
                            local += 1
                        else:
                            external += 1
                    seen.add(proc.pid)
                except psutil.NoSuchProcess:
                    pass
                except psutil.AccessDenied:
                    # Linux may revoke /proc entries during process exit. Only
                    # processes still running with denied access fail the sample.
                    try:
                        if proc.status() == psutil.STATUS_ZOMBIE:
                            exited += 1
                        else:
                            blocked += 1
                    except psutil.NoSuchProcess:
                        exited += 1
            samples += 1
            time.sleep(0.025)
    rows = [json.loads(line) for line in stdout.read_text().splitlines()]
    pages = next((r['counts'] for r in rows if r['type'] == 'round'), {})
    ok = (not child.returncode and pages == dict(http=4, browser=4, stealth=4) and
          local > 0 and external == blocked == 0 and len(seen) > 3)
    print(json.dumps(dict(status='PASS_SAMPLE' if ok else 'NOT_PASSED', platform=platform.platform(),
                          process_count=len(seen), sample_count=samples, denied_live=blocked, exited_observations=exited, loopback_observations=local,
                          external_observations=external, code=child.returncode, pages=pages,
                          vendor_credentials_injected=False,
                          limitations='Connected sockets sampled per process. Short-lived connections and unconnected UDP may be missed.')))
    if not ok:
        raise SystemExit(1)
