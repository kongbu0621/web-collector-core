import { z } from 'zod';
import { resolveAdapter } from '../adapters/registry.js';
import { explicitFields, explicitItems } from '../contracts/data-fields.js';
import { snapshotSource, validateSnapshot, validateRequest } from '../config/index.js';
import type { CollectEvent } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { Admission, admission, type BatchLimits } from './admission.js';
import { collect, validateSignals, type ResumeOptions } from './collect.js';
import { decideCleanup } from './cleanup-decision.js';
import { ResourceScope } from './resource-scope.js';

export interface SourceJob { source: unknown; request: unknown }
export type BatchOptions = Omit<ResumeOptions, 'source'> & { limits?: Partial<BatchLimits> };
export interface BatchEvent { source_id: string; event: CollectEvent }
const batchFields = explicitFields('data_dir', 'signal', 'pause_signal', 'adapter_registry', 'credential_manifest', 'browser_manifest', 'limits');
const jobFields = explicitFields('source', 'request');

const limitsSchema = z.strictObject({
  concurrency: z.number().int().min(1).max(16).default(4),
  per_origin_concurrency: z.number().int().min(1).max(16).default(1),
  max_browsers: z.number().int().min(0).max(16).default(2),
  max_total_attempts: z.number().int().min(1).max(48000).default(300),
});
const limitFields = explicitFields(...Object.keys(limitsSchema.shape));

// At most one unread event per run. A browser reservation is held until the
// owning stream finishes cleanup, including when the consumer exits early.
export async function* collectMany(jobs: readonly SourceJob[], options: BatchOptions): AsyncGenerator<BatchEvent> {
  const snapshot = batchFields(options);
  if (!snapshot)
    throw new CollectorError('CONFIG_INVALID', 'batch', 'Invalid batch options. Put shared budgets in limits.');
  options = snapshot;
  validateSignals(options);
  const parsed = limitsSchema.safeParse(limitFields(options.limits === undefined ? {} : options.limits));
  const items = explicitItems(jobs, 16);
  if (!parsed.success || !items)
    throw new CollectorError('CONFIG_INVALID', 'batch', 'Expected 1 to 16 independent sources and bounded limits.');
  const limits = parsed.data;
  const ids = new Set<string>();
  // Jobs may share source limits, evidence or retention. Pin every policy
  // before parsing any nested source or request fields from the first job.
  const snapshots = items.map(item => {
    const job = jobFields(item);
    if (!job)
      throw new CollectorError('CONFIG_INVALID', 'batch', 'Each job must contain only source and request.');
    return { source: snapshotSource(job.source), request: job.request };
  });
  const pending = snapshots.map(job => {
    const source = validateSnapshot(job.source);
    const request = validateRequest(job.request, source);
    const cost = source.mode === 'auto' ? source.allowed_backends.filter(b => b !== 'impit').length : Number(source.mode !== 'http');
    if (cost > limits.max_browsers || ids.has(source.source_id))
      throw new CollectorError('CONFIG_INVALID', 'batch', 'Duplicate source or insufficient browser capacity for its backend list.');
    ids.add(source.source_id);
    return { source, request, cost };
  });
  // Check every binding after structural validation, before opening any run.
  // Otherwise a job waiting for browser capacity can hide a missing adapter
  // until another source has already published records.
  for (const { source } of pending) resolveAdapter(source, options.adapter_registry);
  const pool = new Admission(limits, pending.map(item => item.source));
  const owner = new ResourceScope(), control = new AbortController();
  owner.defer('abort-streams', () => control.abort(), 0);
  const { limits: _batchLimits, ...common } = options;
  const shared = { ...common, [admission]: pool,
    signal: options.signal ? AbortSignal.any([control.signal, options.signal]) : control.signal };
  type Stream = { iterator: AsyncGenerator<CollectEvent>; source_id: string; cost: number; done: boolean; failed?: unknown };
  const queue: { stream: Stream; step?: IteratorResult<CollectEvent> }[] = [];
  let wake: (() => void) | undefined;
  function read(stream: Stream) {
    void stream.iterator.next().then(
      step => { queue.push({ stream, step }); wake?.(); },
      error => { stream.failed = error; queue.push({ stream }); wake?.(); });
  }
  let active = 0, reserved = 0, primary: unknown;
  try {
    while (pending.length || active) {
      for (let i = 0; i < pending.length;) {
        const job = pending[i]!;
        if (reserved + job.cost > limits.max_browsers) { i++; continue; }
        pending.splice(i, 1);
        const stream: Stream = { iterator: collect(job.request, { ...shared, source: job.source }),
          source_id: job.source.source_id, cost: job.cost, done: false };
        owner.defer('join-' + stream.source_id, async () => {
          if (stream.done) return;
          await stream.iterator.return(undefined);
          if (stream.failed) throw stream.failed;
        }, 10);
        active++; reserved += stream.cost;
        read(stream);
      }
      if (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
      wake = undefined;
      const { stream, step } = queue.shift()!;
      if (!step) { stream.done = true; throw stream.failed; }
      if (step.done) { stream.done = true; active--; reserved -= stream.cost; continue; }
      yield { source_id: stream.source_id, event: step.value };
      read(stream);
    }
  } catch (error) { primary = error; }
  finally {
    const failure = decideCleanup(primary, await owner.close());
    if (failure) throw failure;
  }
}
