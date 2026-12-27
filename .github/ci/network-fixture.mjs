import { execFileSync } from 'node:child_process';

export const sample = (name = 'normal', options = {}) => JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
  ['-B', 'tests/diagnostics/network-audit.py', name, JSON.stringify({ ...options, detail: true })], { encoding: 'utf8' })).report;

export function fixture() {
  const result = sample();
  result.platform = 'Linux-6.8-x86_64-with-glibc2.39';
  const count = (local_packets, off4, off6) => ({ local_packets, off4, off6 });
  return { status: 0, elapsed_ns: 510_000_000, uid: 1001, parent: 'net:[1]', namespace: 'net:[2]',
    interfaces: ['lo'], counters: [count(0, 0, 0), count(0, 1, 1), count(40, 1, 1), count(40, 2, 2)],
    observer: JSON.stringify(result) + '\n' };
}
