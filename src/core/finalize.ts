// A failed finalizer must not prevent the remaining resources from being
// released. Preserve the first failure after every finalizer has been tried.
export async function finalize(actions: Array<() => void | Promise<void>>): Promise<void> {
  let failed = false;
  let first: unknown;
  for (const action of actions) {
    // Synchronous releases must run before yielding: a queued SQLite writer
    // can otherwise block this same thread while a read snapshot stays open.
    try { const pending = action(); if (pending) await pending; }
    catch (error) { if (!failed) { failed = true; first = error; } }
  }
  if (failed) throw first;
}
