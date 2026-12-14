import { isPromise } from 'node:util/types';

export interface CleanupFailure { readonly resource: string; readonly error: unknown }
export type CleanupReport = readonly CleanupFailure[];
export interface ResourceHandle { release(): Promise<void>; disown(): void }
interface Entry {
  name: string; phase: number; index: number;
  action: () => void | Promise<void>;
  started: boolean; done: boolean;
  completed: Promise<void>; complete: () => void;
  failures: CleanupFailure[];
}

// Observe ordinary promises directly so completed tasks leave the queue on
// the first microtask. A proxy can share the prototype without the promise's
// internal state. A custom then or constructor can throw.
function ordinaryPromise(value: unknown): boolean {
  return isPromise(value) && Object.getPrototypeOf(value) === Promise.prototype
    && !Object.hasOwn(value, 'then') && !Object.hasOwn(value, 'constructor');
}

// Invoke immediately after registration, including for reentrant close().
// A throwing then getter must reject the work instead of stranding its entry.
function invoke<T>(action: () => Promise<T>): Promise<T> {
  try {
    const result = action();
    if (ordinaryPromise(result)) return result;
    return new Promise<T>(resolve => resolve(result));
  } catch (error) { return Promise.reject(error); }
}

// A synchronous release must stay synchronous. Read a custom then only once
// and let a native promise adopt nested work and enforce single settlement.
function observeRelease(result: void | Promise<void>): void | Promise<void> {
  if (!result || ordinaryPromise(result)) return result;
  const then = result.then;
  if (typeof then !== 'function') return;
  return new Promise<void>((resolve, reject) => { Reflect.apply(then, result, [resolve, reject]); });
}

/** One owner, explicit release phases, and an observed, shared close promise.
 * This class records cleanup facts; it never chooses a run status or throws a
 * cleanup error. Owners must inspect the report at their decision boundary.
 * Smaller phases release first, then registration order. An interrupt belongs
 * before the work it unblocks. A task must never wait for its own owner to close.
 */
export class ResourceScope {
  private entries: Entry[] = [];
  private nextIndex = 0;
  private closing?: Promise<CleanupReport>;
  private closed = false;

  private register(name: string, action: Entry['action'], phase: number): Entry {
    if (this.closed) throw new Error('Resource scope is closed.');
    let complete!: () => void;
    const completed = new Promise<void>(resolve => { complete = resolve; });
    const entry: Entry = { name, action, phase, index: this.nextIndex++, started: false, done: false, completed, complete, failures: [] };
    this.entries.push(entry); return entry;
  }
  private assertOpen(): void {
    if (this.closing || this.closed) throw new Error('Resource scope is closing.');
  }
  private release(entry: Entry): void | Promise<void> {
    if (entry.started) return entry.done ? undefined : entry.completed;
    entry.started = true;
    const finish = () => { entry.done = true; entry.complete(); };
    try {
      const result = entry.action();
      // A synchronous callback can return the result of re-entering release().
      // That promise is resolved by finish() itself, so it cannot be awaited here.
      const pending = result !== entry.completed && observeRelease(result);
      if (pending) {
        void pending.then(finish, error => { entry.failures.push({ resource: entry.name, error }); finish(); });
        return entry.completed;
      }
    } catch (error) { entry.failures.push({ resource: entry.name, error }); }
    finish();
  }
  defer(name: string, action: Entry['action'], phase = 0): ResourceHandle {
    this.assertOpen();
    const entry = this.register(name, action, phase);
    return {
      release: () => { this.release(entry); return entry.completed; },
      disown: () => {
        this.assertOpen();
        if (entry.started) throw new Error('Resource release already started.');
        // Explicit transfer: the receiving caller now owns the resource.
        entry.action = () => {}; entry.started = true; entry.done = true; entry.complete();
      },
    };
  }
  own<T>(name: string, value: T, release: (value: T) => void | Promise<void>, phase = 0): T {
    this.defer(name, () => release(value), phase); return value;
  }
  child(name: string, child: ResourceScope, phase = 0): ResourceScope {
    this.assertOpen();
    const entry = this.register(name, async () => {
      entry.failures.push(...(await child.close()).map(failure => ({ resource: name + '/' + failure.resource, error: failure.error })));
    }, phase);
    return child;
  }
  /** Reserve ownership BEFORE invoking an async factory. Close waits for a late
   * result and releases it. An acquisition observed during closing rejects.
   * The raw acquisition and caller promise are separate to avoid a wait cycle.
   */
  acquire<T>(name: string, factory: () => Promise<T>, release: (value: T) => void | Promise<void>, phase = 0): Promise<T> {
    this.assertOpen();
    let value: T, acquired = false;
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const entry = this.register(name, async () => { await settled; if (acquired) await observeRelease(release(value)); }, phase);
    const raw = invoke(factory);
    void raw.then(result => { value = result; acquired = true; settle(); }, settle);
    const result = raw.then(async result => {
      if (this.closing || this.closed) {
        // Wait for this entry, not the entire owner (which may join the caller).
        // Do not release early here: earlier interrupt phases must finish first.
        await entry.completed;
        throw new Error('Resource acquisition completed after its owner began closing.');
      }
      return result;
    });
    void result.catch(() => {});
    return result;
  }
  /** Callback work may arrive while its producer is being closed. Observe the
   * rejection immediately, then drain it after the producer's release phase.
   * Fully closed owners reject registration before invoking the callback.
   */
  task(name: string, action: () => Promise<void>, phase = 100): void {
    // Reserve the task before invoking callback code, just like acquisition.
    let complete!: () => void;
    const settled = new Promise<void>(resolve => { complete = resolve; });
    const entry = this.register(name, () => settled, phase);
    void invoke(action).then(() => {
      // A long-lived proxy can finish many callbacks before its final close.
      // Successful settled tasks own nothing; retain only active tasks and
      // failures, rather than growing a history entry for every request/socket.
      this.entries = this.entries.filter(candidate => candidate !== entry);
      complete();
    }, error => { entry.failures.push({ resource: name, error }); complete(); });
  }
  close(): Promise<CleanupReport> {
    if (this.closing) return this.closing;
    let resolve!: (report: CleanupReport) => void;
    this.closing = new Promise<CleanupReport>(done => { resolve = done; });
    // Do not await void releases: synchronous SQLite owners must be released
    // before a queued writer can run on this same thread.
    const drain = async () => {
      const visited = new Set<Entry>();
      while (true) {
        const next = this.entries.filter(entry => !visited.has(entry)).sort((a, b) => a.phase - b.phase || a.index - b.index)[0];
        if (!next) break;
        visited.add(next);
        const pending = this.release(next); if (pending) await pending;
      }
      this.closed = true;
      resolve(Object.freeze(this.entries.slice().sort((a, b) => a.phase - b.phase || a.index - b.index).flatMap(entry => entry.failures)));
    };
    void drain();
    return this.closing;
  }
}
