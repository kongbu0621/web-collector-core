import { Worker } from 'node:worker_threads';
import { CollectorError, checkAbort, abortError } from '../contracts/errors.js';
import type { SourceConfig } from '../contracts/schemas.js';
import type { HttpPage } from '../backends/impit.js';
import type { RegisteredAdapter } from './registry.js';
import { adapterResultSchema, type AdapterResult } from './plugin-contract.js';
import { checkPlainJson } from './plain-json.js';

export async function parsePlugin(page: HttpPage, source: SourceConfig, entry: RegisteredAdapter, signal: AbortSignal): Promise<AdapterResult> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    const invalid = () => new CollectorError('PARSE_ERROR','adapter','The registered adapter failed its bounded output contract.');
    const worker = new Worker(new URL('./plugin-worker.js', import.meta.url), {
      workerData:{page,source,entry}, execArgv:[], env:{}, stdout:true, stderr:true,
      resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:16,stackSizeMb:4},
    });
    const finish = (error?: CollectorError, result?: AdapterResult) => {
      if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', aborted);
      void worker.terminate().then(() => error ? reject(error) : resolve(result!), () => reject(invalid()));
    };
    const aborted = () => finish(abortError(signal));
    const timer = setTimeout(() => finish(new CollectorError('TIMEOUT','adapter','The registered adapter exceeded its execution deadline.')), source.limits.adapter_timeout_ms);
    signal.addEventListener('abort', aborted, {once:true}); if (signal.aborted) aborted();
    let noise = 0;
    for (const output of [worker.stdout, worker.stderr]) output!.on('data', (chunk:Buffer) => { noise += chunk.byteLength; if (noise > 65536) finish(invalid()); });
    worker.on('message', (message:unknown) => {
      try {
        if (message && typeof message === 'object' && 'ok' in message && message.ok === false && 'code' in message && (message.code === 'CONTENT_INVALID' || message.code === 'BUDGET_EXCEEDED')) {
          finish(new CollectorError(message.code,'adapter','The built-in extraction helper rejected the page content or its record budget.')); return;
        }
        if (!message || typeof message !== 'object' || !('ok' in message) || message.ok !== true || !('text' in message) || typeof message.text !== 'string' || Buffer.byteLength(message.text) > source.limits.max_adapter_output_bytes) throw new Error();
        const value:unknown = JSON.parse(message.text); checkPlainJson(value, source.limits.max_adapter_output_bytes);
        const result = adapterResultSchema.parse(value);
        if ((result.records.length ? 'valid' : 'valid_empty') !== result.validation) throw new Error();
        finish(undefined, result);
      } catch { finish(invalid()); }
    });
    worker.on('error', () => finish(invalid()));
    worker.on('exit', () => { if (!settled) finish(invalid()); });
  });
}
