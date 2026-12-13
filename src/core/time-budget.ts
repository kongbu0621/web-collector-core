import { performance } from 'node:perf_hooks';
import { RunStore } from '../storage/run-store.js';
import { CollectorError, checkAbort } from '../contracts/errors.js';

// Reserve time before allowing work. A killed process keeps its unused reservation;
// a graceful stop refunds it. A crash therefore cannot reset the run deadline.
export class TimeBudget {
  readonly control = new AbortController();
  private readonly base: number;
  private readonly start = performance.now();
  private tick?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private finished = false;
  constructor(private readonly store: RunStore, private readonly limit: number) {
    this.base = store.elapsed;
    this.check();
    const remaining = Math.max(0, limit - this.base);
    this.deadline = setTimeout(() => this.expire(), remaining);
    try { this.tick = setInterval(() => { try { this.check(); } catch { /* reason is in control.signal */ } }, 200); }
    catch (error) { clearTimeout(this.deadline); throw error; }
  }
  static timeout(): CollectorError { return new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Cumulative run deadline reached.'); }
  private expire(): void { this.control.abort(TimeBudget.timeout()); }
  check(): void {
    if (this.base + performance.now() - this.start >= this.limit) this.expire();
    checkAbort(this.control.signal);
    try { this.store.setElapsed(Math.min(this.limit, this.base + performance.now() - this.start + 1000)); }
    catch (error) { this.control.abort(error); throw error; }
  }
  finish(observed: AbortSignal = this.control.signal): void {
    if (this.finished) return; this.finished = true;
    const elapsed = this.base + performance.now() - this.start;
    // Synchronous cleanup can outlast the deadline before its timer gets a turn.
    // Check elapsed time before clearing timers, so cleanup cannot erase expiry.
    if (elapsed >= this.limit) this.expire();
    clearInterval(this.tick); clearTimeout(this.deadline);
    // A deadline reached during teardown must not replace an earlier pause.
    // Record the winning deadline atomically with the final time charge.
    const timedOut = observed.reason === this.control.signal.reason &&
      observed.reason instanceof CollectorError && observed.reason.code === 'BUDGET_EXCEEDED';
    this.store.setElapsed(timedOut ? this.limit : Math.min(this.limit, Math.ceil(elapsed)), timedOut);
  }
}
