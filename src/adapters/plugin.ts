import { Worker } from 'node:worker_threads';
import { CollectorError, checkAbort, abortError, safeError } from '../contracts/errors.js';
import type { SourceConfig } from '../contracts/schemas.js';
import type { HttpPage } from '../backends/impit.js';
import type { RegisteredAdapter } from './registry.js';
import { adapterResultSchema, type AdapterResult } from './plugin-contract.js';
import { checkPlainJson } from './plain-json.js';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { decideOperationFailure } from '../core/run-decision.js';

export async function parsePlugin(page: HttpPage, source: SourceConfig, entry: RegisteredAdapter, signal: AbortSignal): Promise<AdapterResult> {
  checkAbort(signal);
  const owner = new ResourceScope();
  let primary: CollectorError | undefined;
  let settled = false;
  try {
    const invalid = () => new CollectorError('PARSE_ERROR','adapter','The registered adapter failed its bounded output contract.');
    const timeout = () => new CollectorError('TIMEOUT','adapter','The registered adapter exceeded its execution deadline.');
    // Startup and parent-side validation share the execution budget. A busy
    // event loop can deliver a message before the overdue timer callback.
    const deadline = performance.now() + source.limits.adapter_timeout_ms;
    const worker = new Worker(new URL('./plugin-worker.js', import.meta.url), {
      workerData:{page:{url:page.url, status:page.status, media_type:page.media_type, text:page.text, retry_after:page.retry_after},source,entry}, execArgv:[], env:{}, stdout:true, stderr:true,
      resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:16,stackSizeMb:4},
    });
    owner.defer('worker', async () => {
      try { await worker.terminate(); }
      catch (error) {
        if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error;
        throw invalid();
      }
    }, 10);
    // Keep the error listener until termination has completed. A terminal outcome
    // is chosen once; resource failure cannot replace its cancellation/deadline.
    const listen = (target: NodeJS.EventEmitter, event: string, listener: (...args: any[]) => void) => {
      owner.defer('listener/' + event, () => { target.removeListener(event, listener); }, 20);
      target.on(event, listener);
    };
    let resolve!: (value: { error?: CollectorError; result?: AdapterResult }) => void;
    const outcome = new Promise<{ error?: CollectorError; result?: AdapterResult }>(done => { resolve = done; });
    const finish = (error?: CollectorError, result?: AdapterResult) => {
      if (settled) return;
      settled = true;
      if (signal.aborted) primary = abortError(signal);
      else if (performance.now() >= deadline) primary = timeout();
      else primary = error;
      resolve(primary ? { error: primary } : { result });
    };
    const failed = () => finish(invalid());
    listen(worker, 'error', failed);
    listen(worker, 'messageerror', failed);
    // Output streams emit their own errors. Observe both before consuming
    // data and keep these handlers until the worker has actually stopped.
    const outputs = [worker.stdout, worker.stderr];
    for (const output of outputs) listen(output!, 'error', failed);
    const aborted = () => finish();
    owner.defer('abort-listener', () => signal.removeEventListener('abort', aborted), 0);
    signal.addEventListener('abort', aborted, {once:true}); if (signal.aborted) aborted();
    let noise = 0;
    for (const output of outputs) listen(output!, 'data', (chunk:Buffer) => { noise += chunk.byteLength; if (noise > 65536) failed(); });
    listen(worker, 'message', (message:unknown) => {
      if (settled) return;
      if (performance.now() >= deadline) { finish(); return; }
      try {
        if (message && typeof message === 'object' && 'ok' in message && message.ok === false && 'code' in message && (message.code === 'CONTENT_INVALID' || message.code === 'BUDGET_EXCEEDED')) {
          finish(new CollectorError(message.code,'adapter','The adapter rejected the page content, numeric precision or record budget.')); return;
        }
        if (!message || typeof message !== 'object' || !('ok' in message) || message.ok !== true || !('text' in message) || typeof message.text !== 'string' || Buffer.byteLength(message.text) > source.limits.max_adapter_output_bytes) throw new Error();
        const value:unknown = JSON.parse(message.text); checkPlainJson(value, source.limits.max_adapter_output_bytes);
        const result = adapterResultSchema.parse(value);
        if ((result.records.length ? 'valid' : 'valid_empty') !== result.validation) throw new Error();
        finish(undefined, result);
      } catch { finish(invalid()); }
    });
    listen(worker, 'exit', () => { if (!settled) finish(invalid()); });
    if (!settled) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) finish();
      else {
        const timer = setTimeout(() => finish(timeout()), Math.ceil(remaining));
        owner.defer('timer', () => clearTimeout(timer), 0);
      }
    }
    const result = await outcome; if (result.error) throw result.error; return result.result!;
  } catch (error) {
    // Construction and listener registration can fail while a stop arrives,
    // even before the abort listener exists. Preserve the first outcome.
    settled = true;
    primary = decideOperationFailure(primary, safeError(error), signal.aborted ? abortError(signal) : undefined);
    throw primary;
  } finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
