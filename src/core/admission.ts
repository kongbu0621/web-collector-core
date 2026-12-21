import { setTimeout as sleep } from 'node:timers/promises';
import { CollectorError, abortError, checkAbort } from '../contracts/errors.js';
import type { SourceConfig } from '../contracts/schemas.js';

export const admission = Symbol('batch-admission');
export interface BatchLimits {
  concurrency: number;
  per_origin_concurrency: number;
  max_browsers: number;
  max_total_attempts: number;
}
type Waiter = { hosts: string[]; grant(): void; reject(error: CollectorError): void };
type Permit = { (): void; commit(): void };
export type WaitKind = 'pace' | 'retry';

// A permit covers one logical attempt including redirects, subresources and
// commit of its outcome. No permit is held while waiting for a retry deadline.
export class Admission {
  private readonly queue: Waiter[] = [];
  private readonly active = new Map<string, number>();
  private running = 0;
  private reserved = 0;
  private attempts = 0;
  private readonly last = new Map<string, number>();
  private readonly spacing = new Map<string, number>();
  private readonly cooldown = new Map<string, number>();
  private readonly sleeping = new Set<{ hosts: string[]; kind: WaitKind; wake: AbortController }>();
  constructor(private readonly limits: BatchLimits, sources: SourceConfig[]) {
    for (const source of sources) for (const host of [...source.allowed_hosts, ...source.resource_hosts]) {
      this.spacing.set(host, Math.max(this.spacing.get(host) ?? 0, source.limits.min_interval_ms));
    }
  }
  private opening: Promise<void> = Promise.resolve();
  initialize(open: () => Promise<void>): Promise<void> {
    const admitted = this.opening.then(open);
    this.opening = admitted.catch(() => {});
    return admitted;
  }
  interval(origin: string): number { return this.spacing.get(new URL(origin).hostname) ?? 0; }
  seen(origin: string): number { return this.last.get(origin) ?? 0; }
  mark(origin: string, time: number): void { this.last.set(origin, Math.max(time, this.seen(origin))); }
  get exhausted(): boolean { return this.attempts >= this.limits.max_total_attempts; }
  limited(hosts: string[], until: number): void {
    for (const host of hosts) this.cooldown.set(host, Math.max(until, this.cooldown.get(host) ?? 0));
    const now = Date.now();
    for (const sleeper of this.sleeping) {
      if (this.cooldownUntil(sleeper.hosts) > now) sleeper.wake.abort();
    }
    this.dispatch();
  }
  // Only interrupt waits before dispatch. The caller rechecks the shared
  // deadline on wake. Requests already on the wire keep their original signal.
  async wait(hosts: string[], ms: number, signal: AbortSignal, kind: WaitKind = 'pace'): Promise<void> {
    checkAbort(signal);
    if (this.cooldownUntil(hosts) > Date.now() || (kind === 'retry' && this.exhausted)) return;
    const sleeper = { hosts, kind, wake: new AbortController() };
    this.sleeping.add(sleeper);
    try { await sleep(ms, undefined, { signal: AbortSignal.any([signal, sleeper.wake.signal]) }); }
    catch (error) { checkAbort(signal); if (!sleeper.wake.signal.aborted) throw error; }
    finally { this.sleeping.delete(sleeper); }
  }
  cooldownUntil(hosts: string[]): number {
    return Math.max(0, ...hosts.map(host => this.cooldown.get(host) ?? 0));
  }
  private dispatch(): void {
    for (let index = 0; index < this.queue.length;) {
      const next = this.queue[index]!;
      const until = this.cooldownUntil(next.hosts), now = Date.now();
      if (until > now) {
        this.queue.splice(index, 1);
        next.reject(new CollectorError('RATE_LIMITED', 'batch', 'Another source is cooling down.', true, until - now));
        continue;
      }
      if (this.exhausted) {
        // Only an overlapping holder can still publish a shared 429.
        // A disjoint request has no reason to wait for a free slot.
        if (next.hosts.some(host => this.active.get(host))) { index++; continue; }
        this.queue.splice(index, 1);
        next.reject(new CollectorError('BUDGET_EXCEEDED', 'batch', 'Batch attempt budget exhausted.'));
        continue;
      }
      if (this.running >= this.limits.concurrency ||
          next.hosts.some(host => (this.active.get(host) ?? 0) >= this.limits.per_origin_concurrency)) {
        index++; continue;
      }
      // A holder can still time out before its start is journaled. Keep
      // eligible peers queued until that reservation commits or returns.
      if (this.attempts + this.reserved >= this.limits.max_total_attempts) {
        index++; continue;
      }
      this.queue.splice(index, 1);
      this.running++; this.reserved++;
      for (const host of next.hosts) this.active.set(host, (this.active.get(host) ?? 0) + 1);
      next.grant();
    }
  }
  acquire(hosts: string[], signal: AbortSignal): Promise<Permit> {
    checkAbort(signal);
    return new Promise((resolve, reject) => {
      const abort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(abortError(signal));
      };
      const done = () => signal.removeEventListener('abort', abort);
      const waiter: Waiter = {
        hosts, reject(error) { done(); reject(error); },
        grant: () => {
          done();
          let state: 'reserved' | 'committed' | 'released' = 'reserved';
          const commit = () => {
            if (state !== 'reserved') return;
            state = 'committed';
            this.reserved--; this.attempts++;
            if (this.exhausted) {
              // Backoff precedes a new attempt. A pacing wait belongs to
              // an already committed attempt, including the last one.
              for (const sleeper of this.sleeping) if (sleeper.kind === 'retry') sleeper.wake.abort();
              this.dispatch();
            }
          };
          const release = () => {
            if (state === 'released') return;
            if (state === 'reserved') this.reserved--;
            state = 'released'; this.running--;
            for (const host of hosts) this.active.set(host, this.active.get(host)! - 1);
            this.dispatch();
          };
          resolve(Object.assign(release, { commit }));
        },
      };
      this.queue.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      this.dispatch();
    });
  }
}
