import { CollectorError } from '../contracts/errors.js';

/** Publish the shared promise before invoking code that can reenter close. */
export function onceAsync<T>(action: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  let pending: typeof action | undefined = action;
  return () => {
    if (result) return result;
    let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void;
    result = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    void result.catch(() => {});
    // Repeated callers need only the result. The action can capture a whole
    // page and its protocol handles even after their release has completed.
    const invoke = pending!;
    pending = undefined;
    try { void invoke().then(resolve, reject); } catch (error) { reject(error); }
    return result;
  };
}

/** Joins caller-owned operations, whose result/error is returned to that caller.
 * Background callbacks belong to ResourceScope.task so their errors are reported.
 * Stop admission and interrupt blocking resources before awaiting drain(). */
export class OperationGroup {
  private readonly active = new Set<Promise<unknown>>();
  private stopped = false;
  get size(): number { return this.active.size; }
  stop(): void { this.stopped = true; }
  run<T>(action: () => Promise<T>): Promise<T> {
    const work = Promise.resolve().then(() => {
      if (this.stopped) throw new CollectorError('CANCELLED', 'lifecycle', 'The resource owner is closing.');
      return action();
    });
    this.active.add(work);
    const done = () => { this.active.delete(work); };
    void work.then(done, done);
    return work;
  }
  async drain(): Promise<void> {
    while (this.active.size) await Promise.allSettled([...this.active]);
  }
}
