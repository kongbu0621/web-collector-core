#!/usr/bin/env node
import { readBoundedUtf8 } from '../storage/bounded-file.js';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { ResourceScope } from '../core/resource-scope.js';
import { collectMany, pruneLocal, collect, resume, capabilities, validateConfig, validateRequest, readRun, exportRun, planCleanup, executeCleanup, loadAdapterRegistry } from '../index.js';
import { resolveAdapter } from '../adapters/registry.js';
import { parseUniqueJson, roundTripsAsNumber } from '../adapters/plain-json.js';
import { CollectorError, safeError } from '../contracts/errors.js';
import type { RunSummary } from '../contracts/schemas.js';

const control = new AbortController();
const pause = new AbortController();
const outputSignal = AbortSignal.any([control.signal, pause.signal]);
const outputEnded = new AbortController();
const drainSignal = AbortSignal.any([outputSignal, outputEnded.signal]);
const owner = new ResourceScope();
const STOP_FLUSH_MS = 1000;
let pipeClosed = false;
let interruptedOutput = false;
let pendingWrites = 0;
let released: (() => void) | undefined;
function broken(): void {
  pipeClosed = true;
  control.abort();
}
function ended(): void {
  // A Writable can finish without a drain, or close without settling an
  // accepted write. Only the latter loses output already sent to the stream.
  if (pendingWrites) broken();
  outputEnded.abort();
  released?.();
}
async function flushOutput(): Promise<void> {
  if (!pendingWrites || interruptedOutput || outputEnded.signal.aborted) return;
  // A small final write may stall without ever requesting 'drain'. Only
  // bound the wait on stop, allowing a flowing pipe to deliver the summary.
  let deadline: NodeJS.Timeout | undefined;
  const onStop = () => {
    deadline = setTimeout(() => {
      interruptedOutput = true;
      released?.();
    }, STOP_FLUSH_MS);
  };
  try {
    await new Promise<void>(resolve => {
      released = resolve;
      if (outputSignal.aborted) onStop();
      else outputSignal.addEventListener('abort', onStop, { once: true });
    });
  } finally {
    clearTimeout(deadline);
    outputSignal.removeEventListener('abort', onStop);
    released = undefined;
  }
}
// Diagnostics are secondary to stdout and the run on disk. Never throw from
// the event loop or cancel a run because its log consumer has gone away.
const diagnostics = new ResourceScope();
let logSink: NodeJS.WriteStream | undefined;
let logClosed = false, logTimedOut = false, pendingLogs = 0;
let logsFlushed: (() => void) | undefined;
function stopLogging(): void {
  logClosed = true;
  logsFlushed?.();
}
function diagnostic(line: string): void {
  if (logClosed) return;
  try {
    const sink = logSink ?? process.stderr;
    if (sink.destroyed || sink.writableEnded) return stopLogging();
    if (!logSink) {
      logSink = sink;
      for (const event of ['error', 'finish', 'close']) {
        diagnostics.defer('stderr-' + event, () => { sink.off(event, stopLogging); });
        sink.on(event, stopLogging);
      }
    }
    let settled = false;
    pendingLogs++;
    sink.write(line, error => {
      if (settled) return;
      settled = true;
      if (error) stopLogging();
      if (--pendingLogs === 0) logsFlushed?.();
    });
  } catch { stopLogging(); }
}
async function flushDiagnostics(): Promise<void> {
  if (logClosed || !pendingLogs) return;
  // Only start the log deadline after the primary output has settled.
  let deadline: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>(resolve => {
      logsFlushed = resolve;
      deadline = setTimeout(() => { logTimedOut = true; stopLogging(); }, STOP_FLUSH_MS);
    });
  } finally {
    clearTimeout(deadline);
    logsFlushed = undefined;
  }
}
function listen(): void {
  owner.defer('stderr-writes', flushDiagnostics, 1);
  const interrupt = () => pause.abort(), terminate = () => control.abort();
  owner.defer('SIGINT', () => { process.off('SIGINT', interrupt); }, 10);
  process.on('SIGINT', interrupt);
  owner.defer('SIGTERM', () => { process.off('SIGTERM', terminate); }, 10);
  process.on('SIGTERM', terminate);
  owner.defer('stdout-error', async () => {
    // Writable can schedule its 'error' event on nextTick after the failed
    // callback. Keep the listener through that turn even inside a microtask.
    if (pipeClosed) await new Promise<void>(resolve => setImmediate(resolve));
    process.stdout.off('error', broken);
  }, 5);
  process.stdout.on('error', broken);
  for (const event of ['finish', 'close']) {
    owner.defer('stdout-' + event, () => { process.stdout.off(event, ended); }, 5);
    process.stdout.on(event, ended);
  }
  owner.defer('stdout-writes', flushOutput, 0);
}
function outputClosed(): CollectorError {
  broken();
  return new CollectorError('CANCELLED', 'output', 'Output consumer closed.');
}
async function write(value: unknown): Promise<void> {
  if (pipeClosed || outputEnded.signal.aborted || process.stdout.destroyed || process.stdout.writableEnded)
    throw outputClosed();
  const line = JSON.stringify(value) + '\n';
  let ready: boolean, settled = false;
  // A synchronous throw and a late callback must retire this write only once.
  const written = (error?: Error | null) => {
    if (settled) return;
    settled = true;
    if (error) broken();
    if (--pendingWrites === 0) released?.();
  };
  pendingWrites++;
  try { ready = process.stdout.write(line, written); }
  catch { written(); throw outputClosed(); }
  if (!ready) {
    // events.once owns and removes its drain, error and abort listeners on
    // every settlement. The write caller always waits for this operation.
    try { await once(process.stdout, 'drain', { signal: drainSignal }); }
    catch (error) {
      if (outputEnded.signal.aborted) {
        if (pipeClosed) throw outputClosed();
        return;
      }
      if (outputSignal.aborted) {
        // Unwind the iterator first. CLI shutdown below then abandons pending
        // stdout writes; durable records are not dependent on their delivery.
        pipeClosed = true; interruptedOutput = true;
        throw new CollectorError('CANCELLED', 'output', 'Output did not drain before the caller stopped the run; inspect local state.');
      }
      throw error;
    }
  }
}
async function json(path: string | undefined): Promise<unknown> {
  if (!path) throw new CollectorError('CONFIG_INVALID', 'cli', 'Missing required file option.');
  try {
    return parseUniqueJson(await readBoundedUtf8(path, 1048576), (value, token) => {
      if (!roundTripsAsNumber(value, token))
        throw new CollectorError('CONFIG_INVALID', 'cli', 'JSON number would lose precision. Use strings for long identifiers.');
      return value;
    });
  } catch (error) {
    if (error instanceof CollectorError && (error.code === 'CONFIG_INVALID' || error.code === 'STORAGE_ERROR')) throw error;
    throw new CollectorError('CONFIG_INVALID', 'cli', 'Input must be a readable regular UTF-8 JSON file no larger than 1 MiB with unique member names.');
  }
}
function exitCode(summary: RunSummary): number {
  return summary.status === null ? 5 : ({ success: 0, partial: 3, failed: 4, cancelled: 130 })[summary.status];
}
async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>;
  try {
    const parsed = parseArgs({ allowPositionals: true, tokens: true, options: {
      jobs: { type: 'string' }, target: { type: 'string' }, credentials: { type: 'string' },
      adapters: { type: 'string' }, source: { type: 'string' }, request: { type: 'string' },
      'data-dir': { type: 'string' }, 'run-id': { type: 'string' }, 'browser-manifest': { type: 'string' },
      format: { type: 'string' }, 'max-bytes': { type: 'string' }, apply: { type: 'boolean' },
      'dry-run': { type: 'boolean' }, 'retain-days': { type: 'string' }, 'max-entries': { type: 'string' },
    } });
    // parseArgs would silently keep the last duplicate. Never turn an explicit
    // but empty selector into an unrestricted operation, or blank days into 0.
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== 'option') continue;
      if (seen.has(token.name) || token.value?.trim() === '' ||
          (['retain-days', 'max-entries', 'max-bytes'].includes(token.name) && !/^\d+$/.test(token.value ?? '')))
        throw new Error();
      seen.add(token.name);
    }
    args = parsed;
  }
  catch { throw new CollectorError('CONFIG_INVALID', 'cli', 'Invalid command-line options.'); }
  const [command, ...extra] = args.positionals;
  const values = args.values as Record<string, string | undefined>;
  if (extra.length) throw new CollectorError('CONFIG_INVALID', 'cli', 'Unexpected positional arguments.');
  const accepted: Record<string, string[]> = { batch: ['data-dir', 'browser-manifest', 'adapters', 'jobs', 'credentials'], prune: ['data-dir', 'target', 'dry-run', 'apply'], cleanup: ['data-dir', 'dry-run', 'apply', 'run-id', 'retain-days', 'max-entries'], doctor: ['data-dir', 'browser-manifest'], validate: ['source', 'request', 'adapters'], collect: ['source', 'request', 'data-dir', 'browser-manifest', 'adapters', 'credentials'], export: ['run-id', 'data-dir', 'format', 'max-bytes'], inspect: ['run-id', 'data-dir'], resume: ['run-id', 'data-dir', 'source', 'browser-manifest', 'adapters', 'credentials'] };
  if (command && Object.hasOwn(accepted, command) && Object.keys(values).some(key => !accepted[command]!.includes(key)))
    throw new CollectorError('CONFIG_INVALID', 'cli', 'This command does not accept one of the supplied options.');
  if (command === 'doctor') { const result = await capabilities({ data_dir: values['data-dir'], browser_manifest: values['browser-manifest'] }); await write(result); process.exitCode = result.backends.impit.available && result.data_directory.writable !== false && (!values['browser-manifest'] || (result.backends.chromium.available && result.backends.camoufox.available)) ? 0 : 2; return; }
  if (command === 'validate') {
    const source = validateConfig(await json(values.source));
    const adapter = resolveAdapter(source, values.adapters ? await loadAdapterRegistry(values.adapters) : undefined);
    if (values.request) validateRequest(await json(values.request), source);
    if (!values.request && adapter?.seed_urls.length) validateRequest({schema_version:'4',source_id:source.source_id,seed_urls:adapter.seed_urls},source);
    await write({ schema_version: '4', valid: true, source_adapter: adapter?.binding ?? null, mode: source.mode, runtime_checked: false, source_id: source.source_id }); return;
  }
  if (!['collect', 'inspect', 'resume', 'export', 'cleanup', 'prune', 'batch'].includes(command ?? '')) {
    throw new CollectorError('CONFIG_INVALID', 'cli', 'Use doctor, validate --source FILE, collect --source FILE [--request FILE] [--adapters ABSOLUTE_MANIFEST] --data-dir ABSOLUTE_PATH, inspect --run-id ID --data-dir ABSOLUTE_PATH, resume --run-id ID --data-dir ABSOLUTE_PATH, export --run-id ID --format jsonl|json|csv --data-dir ABSOLUTE_PATH, or cleanup --dry-run|--apply [--run-id ID] --data-dir ABSOLUTE_PATH.');
  }
  if (!values['data-dir']) throw new CollectorError('CONFIG_INVALID', 'cli', '--data-dir is required.');
  if (command === 'prune') {
    if ((args.values['dry-run'] === true) === (args.values.apply === true))
      throw new CollectorError('CONFIG_INVALID', 'cli', 'Select exactly one of --dry-run or --apply.');
    await write(await pruneLocal({ data_dir: values['data-dir'], target: await json(values.target) as import('../index.js').PruneTarget, apply: args.values.apply === true }));
    return;
  }
  if (command === 'cleanup') {
    if ((args.values['dry-run'] === true) === (args.values.apply === true)) throw new CollectorError('CAPABILITY_UNAVAILABLE','cli','Select exactly one of cleanup --dry-run or cleanup --apply.');
    const options={data_dir:values['data-dir'],retain_days:values['retain-days']===undefined?undefined:Number(values['retain-days']),max_entries:values['max-entries']===undefined?undefined:Number(values['max-entries']),run_ids:values['run-id']===undefined?undefined:[values['run-id']],signal:AbortSignal.any([control.signal,pause.signal])};
    if(args.values.apply===true){const result=await executeCleanup(options);await write(result);process.exitCode=result.status==='completed'?0:result.status==='cancelled'?130:3;}
    else {const report=await planCleanup(options);await write(report);process.exitCode=report.scan_complete?0:3;}
    return;
  }
  if (command === 'export') {
    await write(await exportRun(values['run-id'] ?? '', { data_dir: values['data-dir'], format: (values.format ?? 'jsonl') as 'jsonl' | 'json' | 'csv',
      max_bytes: values['max-bytes'] === undefined ? undefined : Number(values['max-bytes']), signal: AbortSignal.any([control.signal, pause.signal]) })); return;
  }
  if (command === 'inspect') { await write(await readRun(values['run-id'] ?? '', { data_dir: values['data-dir'] })); return; }
  let summary: RunSummary | undefined;
  const options = { credential_manifest: values.credentials, adapter_registry: values.adapters ? await loadAdapterRegistry(values.adapters) : undefined, data_dir: values['data-dir'], signal: control.signal, pause_signal: pause.signal, browser_manifest: values['browser-manifest'] };
  if (command === 'batch') {
    const input = await json(values.jobs) as { jobs: import('../index.js').SourceJob[]; limits?: import('../index.js').BatchOptions['limits'] };
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['jobs', 'limits'].includes(key)))
      throw new CollectorError('CONFIG_INVALID', 'cli', 'Expected a jobs array and optional batch limits.');
    const codes: number[] = [];
    let failed: CollectorError | undefined;
    for await (const envelope of collectMany(input.jobs, { ...options, limits: input.limits })) {
      try { await write(envelope); }
      catch (error) { failed = pipeClosed ? new CollectorError('CANCELLED', 'output', 'Output consumer closed.') : safeError(error); break; }
      const event = envelope.event;
      if (event.type === 'run_finished' || event.type === 'run_paused') codes.push(exitCode(event.data));
    }
    if (failed) throw failed;
    if (codes.length !== input.jobs.length) throw new CollectorError('INTERNAL_ERROR', 'cli', 'Missing source summary.');
    process.exitCode = [130, 4, 5, 3, 0].find(code => codes.includes(code));
    return;
  }
  const events = command === 'resume' ? resume(values['run-id'] ?? '', { ...options, source: values.source ? await json(values.source) : undefined }) :
    collect(values.request ? await json(values.request) : undefined, { ...options, source: await json(values.source) });
  let outputFailure: CollectorError | undefined;
  for await (const event of events) {
    // A throw in a for-await body suppresses failures from iterator.return().
    // Break normally so storage cleanup can report an independent failure.
    try { await write(event); }
    catch (error) {
      outputFailure = pipeClosed ? new CollectorError('CANCELLED', 'output', 'Output consumer closed. Inspect the local run.') : safeError(error);
      break;
    }
    if (event.type === 'warning') diagnostic(`${event.data.code}: ${event.data.message}\n`);
    if (event.type === 'run_finished' || event.type === 'run_paused') summary = event.data;
  }
  if (outputFailure) throw outputFailure;
  if (!summary) throw new CollectorError('INTERNAL_ERROR', 'cli', 'Run ended without a terminal summary.');
  process.exitCode = exitCode(summary);
}
try { listen(); await main(); }
catch (error) {
  const failure = safeError(error);
  process.exitCode = ['CONFIG_INVALID', 'CAPABILITY_UNAVAILABLE', 'POLICY_DENIED'].includes(failure.code) ? 2 : failure.code === 'CANCELLED' || pipeClosed ? 130 : 4;
  if (!pipeClosed) { await write({ schema_version: '4', type: 'error', run_id: null, seq: null, error: failure.toJSON() }).catch(() => {}); }
  diagnostic(`${failure.code}: ${failure.message}\n`);
}
finally {
  const failures = await owner.close();
  // A late pipe failure can arrive after main selected a successful exit.
  if (pipeClosed) process.exitCode = 130;
  if (failures.length) {
    if (!process.exitCode) process.exitCode = 4;
    diagnostic('INTERNAL_ERROR: CLI resource cleanup failed.\n');
    await flushDiagnostics();
  }
  // Like stdout, stderr may emit error on nextTick after its callback.
  if (logClosed) await new Promise<void>(resolve => setImmediate(resolve));
  await diagnostics.close();
}
// Blocked process streams can keep Node alive even after iterator cleanup.
if (interruptedOutput) process.exit(130);
if (logTimedOut) process.exit(process.exitCode ?? 0);
