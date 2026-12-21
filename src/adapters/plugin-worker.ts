import { parentPort, workerData } from 'node:worker_threads';
import { registerHooks } from 'node:module';
import { finished } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CollectorError } from '../contracts/errors.js';
import { extract } from './extract.js';
import { validateConfig } from '../config/index.js';
import { checkPlainJson, freezeJson } from './plain-json.js';
import { adapterResultSchema, type SourceAdapter, type SourceAdapterContext, type BuiltinExtraction } from './plugin-contract.js';
import type { RegisteredAdapter } from './registry.js';
import type { HttpPage } from '../backends/impit.js';
import type { SourceConfig } from '../contracts/schemas.js';

const data = workerData as { entry: RegisteredAdapter; page: HttpPage; source: SourceConfig };
if (!parentPort) throw new Error('Adapter execution requires a Worker.');
// A zero-byte write can have a callback even when writableLength is zero.
// Track writes in this page's Worker, keeping the original methods for flushes.
let flushing = false;
const outputs = [process.stdout, process.stderr].map(stream => {
  const uncork = () => {
    while (!stream.destroyed && stream.writableCorked) stream.uncork();
  };
  return { stream, write: stream.write.bind(stream), pending: false, scheduled: false, uncork };
});
// A logger may share a write or cork method and bind it to either stream.
// Track the receiver that actually owns the queue, including empty writes.
const outputFor = (receiver: unknown) => outputs.find(output => output.stream === receiver);
for (const { stream } of outputs) {
  stream.write = new Proxy(stream.write, {
    apply(write, receiver, args) {
      const output = outputFor(receiver);
      if (output) output.pending = true;
      return Reflect.apply(write, receiver, args);
    },
  });
  // A callback on either stream can cork this one again while its flush
  // write is waiting. That write cannot wake the loop until we uncork it.
  // Leave batching during parse alone and coalesce nested corks per turn.
  const cork = stream.cork;
  stream.cork = function () {
    cork.call(this);
    const output = outputFor(this);
    if (flushing && output && !output.scheduled) {
      output.scheduled = true;
      setImmediate(() => { output.scheduled = false; output.uncork(); });
    }
  };
}
let message: { ok: true; text: string } | { ok: false; code: string };
try {
  const { entry, page, source } = data;
  const url = 'data:text/javascript;base64,' + Buffer.from(entry.code).toString('base64');
  // Self-contained modules keep the manifest hash meaningful and survive relocation.
  // This restricts ordinary imports, not hostile code: plugins are explicitly trusted Node code.
  registerHooks({ resolve(specifier, context, next) {
    if (specifier !== url) throw new Error('Adapter imports are disabled');
    return next(specifier, context);
  } });
  const module = (await import(url)).default as SourceAdapter;
  if (!module || module.api_version !== '1' || module.id !== entry.binding.id || module.version !== entry.binding.version || typeof module.parse !== 'function') throw new Error('Adapter metadata');
  if (source.extraction.adapter !== 'plugin') throw new Error('Adapter selection');
  const context: SourceAdapterContext = Object.freeze({
    page: Object.freeze({url:page.url, status:page.status, media_type:page.media_type, text:page.text}),
    options: freezeJson(source.extraction.options),
    limits: Object.freeze({max_records_per_page:source.limits.max_records_per_page, max_links_per_page:source.limits.max_links_per_page}),
    extract(rule: BuiltinExtraction) {
      checkPlainJson(rule, 1048576);
      // The helper only parses the page. The original backend owns evidence
      // capture, including screenshots that do not apply to HTTP mode.
      const config = validateConfig({...source, mode:'http', discovery:undefined, evidence:undefined, extraction:rule});
      if (config.extraction.adapter === 'plugin') throw new Error('Recursive adapter');
      return extract(page, config, '00000000-0000-4000-8000-000000000000').map(record => ({id:record.source_record_id ?? record.record_key, payload:record.payload}));
    },
  });
  const result: unknown = await module.parse(context);
  checkPlainJson(result, source.limits.max_adapter_output_bytes);
  const parsed = adapterResultSchema.parse(result);
  if ((parsed.records.length ? 'valid' : 'valid_empty') !== parsed.validation) throw new Error('Adapter empty validation');
  const text = JSON.stringify(parsed);
  if (Buffer.byteLength(text) > source.limits.max_adapter_output_bytes) throw new Error('Adapter output limit');
  message = {ok:true,text};
} catch (error) {
  const code = error instanceof CollectorError && ['CONTENT_INVALID','BUDGET_EXCEEDED'].includes(error.code) ? error.code : 'PARSE_ERROR';
  message = {ok:false,code}; // Never relay plugin exceptions, stdout or code into the event stream.
}

async function flushOutput(): Promise<void> {
  // A queued callback can write to either stream. Keep both open through
  // the current ticks and microtasks, then recheck after each batch of writes.
  // The parent still owns the deadline, cancellation and combined byte cap.
  flushing = true;
  for (;;) {
    await new Promise<void>(resolve => process.nextTick(resolve));
    await nextTurn();
    const active = outputs.filter(({ stream, pending }) => {
      // end() followed by destroy() can leave writableEnded true forever
      // without a finish event. Recheck after callbacks on either stream.
      if (stream.writableAborted || stream.errored) throw new Error('Adapter output interrupted');
      return pending || (stream.writableEnded && !stream.writableFinished);
    });
    // Worker termination owns the open streams. Ending them here would
    // run plugin finish handlers while the sibling stream is closing.
    if (!active.length) return;
    await Promise.all(active.map(async output => {
      output.pending = false;
      const { stream } = output;
      // end(chunk) may still have its final chunk queued behind a write
      // when a callback corked the stream before flushing began.
      output.uncork();
      if (stream.writableEnded) return finished(stream, { readable: false, cleanup: true });
      // A zero-byte write waits behind the queued bytes without ending the
      // stream or adding to the output budget.
      await new Promise<void>((resolve, reject) => output.write('', error => error ? reject(error) : resolve()));
    }));
  }
}

try {
  await flushOutput();
  parentPort.postMessage(message);
} finally { parentPort.close(); }
