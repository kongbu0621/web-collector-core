import { performance } from 'node:perf_hooks';
import { RunStore } from '../storage/run-store.js';
import { CollectorError, checkAbort, safeError } from '../contracts/errors.js';
import { decideCleanup } from './cleanup-decision.js';
import type { CleanupFailure } from './resource-scope.js';

// Reserve time before allowing work. A killed process keeps its unused reservation;
// a graceful stop refunds it. A crash therefore cannot reset the run deadline.
export class TimeBudget {
  readonly control = new AbortController();
  private readonly base: number;
  private readonly start = performance.now();
  private tick?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private finished = false;
  constructor(private readonly store: RunStore, private readonly limit: number, register?: (budget: TimeBudget) => void) {
    this.base = store.elapsed;
    // Keep an expired budget available to its owner for signal merging and
    // settlement, even when the initial SQLite read consumed the last ms.
    const remaining = this.reserve();
    // A successful reservation already needs settlement, even if neither
    // timer can be created. Let the run join it in normal teardown order.
    let owned = false;
    try {
      if (register) { register(this); owned = true; }
      if (!remaining) return;
      this.deadline = setTimeout(() => { if (!this.finished) this.expire(); }, Math.ceil(remaining));
      this.tick = setInterval(() => {
        if (this.finished) return;
        try { this.check(); } catch { /* reason is in control.signal */ }
      }, 200);
    } catch (error) {
      if (!owned) {
        try { this.finish(); }
        catch (cleanup) { throw decideCleanup(safeError(error), [{ resource: 'budget', error: cleanup }])!; }
      }
      throw error;
    }
  }
  static timeout(): CollectorError { return new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Cumulative run deadline reached.'); }
  private expire(): void { this.control.abort(TimeBudget.timeout()); }
  private elapsed(): number { return this.base + (performance.now() - this.start); }
  private reserve(): number {
    if (this.control.signal.aborted) return 0;
    const elapsed = this.elapsed();
    if (elapsed < this.limit) {
      try { this.store.setElapsed(Math.min(this.limit, elapsed + 1000)); }
      catch (error) { this.control.abort(error); throw error; }
      // A synchronous reservation can itself cross the deadline. Do not
      // start a backend or dispatch a request with the old time remaining.
      const remaining = this.limit - this.elapsed();
      if (remaining > 0) return remaining;
    }
    this.expire();
    return 0;
  }
  check(): void {
    this.reserve();
    checkAbort(this.control.signal);
  }
  // The request counter is another synchronous commit. Recheck the clock
  // after it without starting yet another potentially blocking reservation.
  checkDeadline(): void {
    if (this.elapsed() >= this.limit) this.expire();
    checkAbort(this.control.signal);
  }
  finish(observed: AbortSignal = this.control.signal): void {
    if (this.finished) return; this.finished = true;
    const elapsed = this.elapsed();
    // Synchronous cleanup can outlast the deadline before its timer gets a turn.
    // Check elapsed time before clearing timers, so cleanup cannot erase expiry.
    if (elapsed >= this.limit) this.expire();
    const failures: CleanupFailure[] = [];
    const release = (resource: string, timer: NodeJS.Timeout | undefined, clear: (timer: NodeJS.Timeout) => void) => {
      if (timer === undefined) return;
      try { clear(timer); }
      catch (error) {
        failures.push({ resource, error });
        // A host wrapper may throw before cancelling the Node timer.
        try { timer[Symbol.dispose](); }
        catch (error) { failures.push({ resource: resource + '/dispose', error }); }
      }
    };
    release('tick', this.tick, clearInterval);
    release('deadline', this.deadline, clearTimeout);
    // A deadline reached during teardown must not replace an earlier pause.
    // Record the winning deadline atomically with the final time charge.
    const timedOut = observed.reason === this.control.signal.reason &&
      observed.reason instanceof CollectorError && observed.reason.code === 'BUDGET_EXCEEDED';
    try { this.store.setElapsed(timedOut ? this.limit : Math.min(this.limit, Math.ceil(elapsed)), timedOut); }
    catch (error) { failures.push({ resource: 'elapsed', error }); }
    if (failures.length) throw decideCleanup(undefined, failures)!;
  }
}
