import { CollectorError } from '../contracts/errors.js';
import type { RunSummary, SourceConfig } from '../contracts/schemas.js';

/** Facts are sampled by the orchestrator. This module performs no I/O, reads no
 * clock or AbortSignal, and never mutates the supplied journal snapshot. */
interface FailureFacts {
  primaryFailure?: CollectorError;
}
interface StopFacts extends FailureFacts {
  phase: 'stops';
  observedStop?: CollectorError;
  budgetStop?: CollectorError;
  explicitlyCancelled: boolean;
}
interface CompletionFacts {
  phase: 'before_commit';
  effectiveFailure?: CollectorError;
  cooldownReason?: string;
  current: RunSummary;
  limits: Pick<SourceConfig['limits'], 'max_pages' | 'max_total_attempts' | 'run_timeout_ms'>;
  elapsedMs: number;
  nextSeq: number;
  finishedAt: string;
}
export type RunDecisionFacts = BeforeCleanup | StopFacts | CompletionFacts;
type BeforeCleanup = FailureFacts & { phase: 'before_cleanup'; deliveryFailure?: CollectorError; callerStopped?: boolean };
type Stop = { kind: 'ready'; effectiveFailure?: CollectorError };
type Fault = { kind: 'error'; error: CollectorError };
type Completion = {
  kind: 'finish';
  eventType: 'run_finished' | 'run_paused';
  summary: RunSummary;
  effectiveFailure?: CollectorError;
  warning?: CollectorError;
};

/** Preserve callback classification across the scheduler boundary, including
 * setup failures that race a stop before a page handler has captured them. */
export function decideOperationFailure(primary: CollectorError | undefined, caught: CollectorError, observedStop?: CollectorError, reported: readonly (CollectorError | undefined)[] = []): CollectorError {
  return [primary, caught, ...reported, observedStop].find(error => error?.code === 'STORAGE_ERROR')
    ?? primary ?? observedStop ?? caught;
}

export function discoveryStopReason(discovery: RunSummary['discovery']) {
  return discovery.pagination_rejected ? 'pagination_target_rejected' : discovery.pagination_loops ? 'pagination_loop' :
    discovery.queue_limited ? 'max_queued_urls' : discovery.depth_limited ? 'max_depth' :
    discovery.link_limited ? 'max_links_per_page' : null;
}

export function decideRun(facts: BeforeCleanup): Fault | { kind: 'drain' };
export function decideRun(facts: StopFacts): Fault | Stop;
export function decideRun(facts: CompletionFacts): Completion;
export function decideRun(facts: RunDecisionFacts): Fault | Stop | Completion | { kind: 'drain' } {
  if (facts.phase !== 'before_commit') {
    // Check the primary storage fault before cleanup; check budget/stop faults
    // after cleanup but before reading the summary. Cleanup outcomes are
    // classified by the pure cleanup decision before reaching this boundary.
    if (facts.primaryFailure?.code === 'STORAGE_ERROR') return { kind: 'error', error: facts.primaryFailure };
    if (facts.phase === 'before_cleanup') return facts.deliveryFailure && !facts.callerStopped ? { kind: 'error', error: facts.deliveryFailure } : { kind: 'drain' };
    if (facts.budgetStop?.code === 'STORAGE_ERROR') return { kind: 'error', error: facts.budgetStop };
    if (facts.observedStop?.code === 'STORAGE_ERROR') return { kind: 'error', error: facts.observedStop };
    // observedStop is the first merged stop. Explicit cancellation can supersede
    // that first reason until the ending transaction, unlike a later pause.
    return { kind: 'ready', effectiveFailure: facts.explicitlyCancelled
      ? new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.')
      : facts.observedStop ?? facts.primaryFailure };
  }
  const failure = facts.effectiveFailure;
  const current = facts.current;
  const pausedReason = failure?.code === 'PAUSED' ? 'caller_paused' : facts.cooldownReason;
  const cancelled = failure?.code === 'CANCELLED';
  const paused = !cancelled && !!pausedReason;
  const discoveryStop = discoveryStopReason(current.discovery);
  const attemptsCapped = !paused && !cancelled && current.counts.pending_pages > 0 &&
    (current.counts.attempts >= facts.limits.max_total_attempts ||
      (failure?.code === 'BUDGET_EXCEEDED' && failure.stage === 'batch'));
  // The stored elapsed time is rounded up. Reaching the displayed limit
  // alone does not mean the monotonic deadline stopped the run.
  const timedOut = facts.elapsedMs >= facts.limits.run_timeout_ms &&
    failure?.code === 'BUDGET_EXCEEDED' && failure.stage === 'runtime';
  const capped = attemptsCapped || !!current.errors.BUDGET_EXCEEDED || current.counts.unique_pages > facts.limits.max_pages || !!discoveryStop;
  const incomplete = current.counts.failed_pages > 0 || current.counts.pending_pages > 0 || !!failure || capped;
  const status = cancelled ? 'cancelled' : !incomplete ? 'success' : current.counts.succeeded_pages > 0 ? 'partial' : 'failed';
  const warning = failure && !['PAUSED', 'CANCELLED'].includes(failure.code) && !current.errors[failure.code] ? failure : undefined;
  return {
    kind: 'finish', effectiveFailure: failure, warning,
    eventType: paused ? 'run_paused' : 'run_finished',
    summary: {
      ...current, seq: facts.nextSeq,
      lifecycle_state: paused ? 'paused' : cancelled ? 'cancelled' : status === 'failed' ? 'failed' : 'completed', status: paused ? null : status,
      coverage: capped ? 'capped' : incomplete ? 'unknown' : 'complete', resumable: paused,
      stop_reason: paused ? pausedReason! : cancelled ? 'caller_cancelled' : current.counts.unique_pages > facts.limits.max_pages ? 'max_pages' : timedOut ? 'run_timeout' : attemptsCapped ? 'max_total_attempts' : discoveryStop ?? (capped ? 'page_budget' : failure ? failure.code : current.counts.failed_pages ? 'page_failures' : 'queue_exhausted'),
      finished_at: paused ? null : facts.finishedAt,
    },
  };
}
