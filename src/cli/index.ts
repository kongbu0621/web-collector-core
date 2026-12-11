#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { collect, capabilities, validateConfig, validateRequest, readRun } from '../index.js';
import { CollectorError, safeError } from '../contracts/errors.js';
import type { RunSummary } from '../contracts/schemas.js';

const control = new AbortController();
process.once('SIGINT', () => control.abort()); // S1 cancellation, not a pretend resumable pause.
process.once('SIGTERM', () => control.abort());
let pipeClosed = false;
process.stdout.on('error', () => { pipeClosed = true; control.abort(); });
async function write(value: unknown): Promise<void> {
  if (pipeClosed) throw new CollectorError('CANCELLED', 'output', 'Output consumer closed.');
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
}
async function json(path: string | undefined): Promise<unknown> {
  if (!path) throw new CollectorError('CONFIG_INVALID', 'cli', 'Missing required file option.');
  try {
    const content = await readFile(path); if (content.byteLength > 1048576) throw new Error();
    return JSON.parse(content.toString('utf8'));
  } catch { throw new CollectorError('CONFIG_INVALID', 'cli', 'Input must be a readable UTF-8 JSON file no larger than 1 MiB.'); }
}
function exitCode(summary: RunSummary): number {
  return ({ success: 0, partial: 3, failed: 4, cancelled: 130 })[summary.status];
}
async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>;
  try { args = parseArgs({ allowPositionals: true, options: { source: { type: 'string' }, request: { type: 'string' }, 'data-dir': { type: 'string' }, 'run-id': { type: 'string' }, 'browser-manifest': { type: 'string' } } }); }
  catch { throw new CollectorError('CONFIG_INVALID', 'cli', 'Invalid command-line options.'); }
  const [command, ...extra] = args.positionals;
  const values = args.values as Record<string, string | undefined>;
  if (extra.length) throw new CollectorError('CONFIG_INVALID', 'cli', 'Unexpected positional arguments.');
  const accepted: Record<string, string[]> = { doctor: ['data-dir', 'browser-manifest'], validate: ['source', 'request'], collect: ['source', 'request', 'data-dir', 'browser-manifest'], inspect: ['run-id', 'data-dir'] };
  if (command && accepted[command] && Object.keys(values).some(key => !accepted[command]!.includes(key)))
    throw new CollectorError('CONFIG_INVALID', 'cli', 'This command does not accept one of the supplied options.');
  if (command === 'doctor') { const result = await capabilities({ data_dir: values['data-dir'], browser_manifest: values['browser-manifest'] }); await write(result); process.exitCode = result.backends.impit.available && result.data_directory.writable !== false && (!values['browser-manifest'] || (result.backends.chromium.available && result.backends.camoufox.available)) ? 0 : 2; return; }
  if (command === 'validate') {
    const source = validateConfig(await json(values.source));
    if (values.request) validateRequest(await json(values.request), source);
    await write({ schema_version: '2', valid: true, mode: source.mode, runtime_checked: false, source_id: source.source_id }); return;
  }
  if (!['collect', 'inspect'].includes(command ?? '')) {
    if (['resume', 'export', 'cleanup'].includes(command ?? '')) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'cli', 'This command is not implemented in this milestone.');
    throw new CollectorError('CONFIG_INVALID', 'cli', 'Use doctor, validate --source FILE, collect --source FILE --request FILE --data-dir ABSOLUTE_PATH, or inspect --run-id ID --data-dir ABSOLUTE_PATH.');
  }
  if (!values['data-dir']) throw new CollectorError('CONFIG_INVALID', 'cli', '--data-dir is required.');
  if (command === 'inspect') { await write(await readRun(values['run-id'] ?? '', { data_dir: values['data-dir'] })); return; }
  let summary: RunSummary | undefined;
  for await (const event of collect(await json(values.request), { source: await json(values.source), data_dir: values['data-dir'], signal: control.signal, browser_manifest: values['browser-manifest'] })) {
    await write(event);
    if (event.type === 'warning') process.stderr.write(`${event.data.code}: ${event.data.message}\n`);
    if (event.type === 'run_finished') summary = event.data;
  }
  if (!summary) throw new CollectorError('INTERNAL_ERROR', 'cli', 'Run ended without a terminal summary.');
  process.exitCode = exitCode(summary);
}
try { await main(); }
catch (error) {
  const failure = safeError(error);
  process.exitCode = ['CONFIG_INVALID', 'CAPABILITY_UNAVAILABLE', 'POLICY_DENIED'].includes(failure.code) ? 2 : failure.code === 'CANCELLED' || pipeClosed ? 130 : 4;
  if (!pipeClosed) { await write({ schema_version: '2', type: 'error', run_id: null, seq: null, error: failure.toJSON() }).catch(() => {}); }
  process.stderr.write(`${failure.code}: ${failure.message}\n`);
}
