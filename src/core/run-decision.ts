import { CollectorError } from '../contracts/errors.js';
import type { BackendName, ErrorInfo, RunSummary, SourceConfig } from '../contracts/schemas.js';

export function failedValidation(code: ErrorInfo['code']) {
  return ['CONTENT_INVALID', 'PARSE_ERROR', 'BLOCKED', 'HUMAN_REQUIRED'].includes(code) ? 'invalid' : 'not_run';
}

// A retry deadline is recorded before any remaining attempt budget is
// considered. Backend changes and shared rate limits use separate rules.
export function usesRetryBackoff(source: SourceConfig, error: ErrorInfo): boolean {
  return source.limits.retry_transient_errors && error.retryable &&
    ['NETWORK_ERROR', 'TIMEOUT', 'HTTP_ERROR', 'BROWSER_CRASH'].includes(error.code);
}

export function backendOrder(source: SourceConfig): BackendName[] {
  return source.mode === 'auto' ? source.allowed_backends :
    [source.mode === 'http' ? 'impit' : source.mode === 'browser' ? 'chromium' : 'camoufox'];
}

// An interrupted start or an uncommitted valid response keeps its backend.
// Decide eligibility before applying limits so permanent errors keep their cause.
export function attemptBackend(source: SourceConfig, previous: BackendName | null, error?: ErrorInfo | null): BackendName | undefined {
  const selected = previous ?? backendOrder(source)[0]!;
  if (!error) return selected;
  if (['PAUSED', 'RATE_LIMITED'].includes(error.code)) return selected;
  if (source.mode === 'auto' && ['BLOCKED', 'CONTENT_INVALID', 'CAPABILITY_UNAVAILABLE'].includes(error.code)) {
    const order = source.allowed_backends;
    return order[order.indexOf(selected) + 1];
  }
  if (usesRetryBackoff(source, error)) return selected;
}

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
type BeforeCleanup = FailureFacts & { phase: 'before_cleanup'; deliveryFailure?: CollectorError };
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

function limitDecision(current: RunSummary, limits: CompletionFacts['limits'],
  facts: { stopped: boolean; batchLimit: boolean; timedOut: boolean }) {
  const discovery = discoveryStopReason(current.discovery);
  const pages = current.counts.unique_pages > limits.max_pages;
  const attempts = !facts.stopped && current.counts.pending_pages > 0 &&
    (current.counts.attempts >= limits.max_total_attempts || facts.batchLimit);
  const capped = pages || attempts || !!discovery || !!current.errors.BUDGET_EXCEEDED;
  const reason = pages ? 'max_pages' : facts.timedOut ? 'run_timeout' : attempts ? 'max_total_attempts'
    : discovery ?? (capped ? 'page_budget' : null);
  return { capped, reason };
}

/** Check what can be reconstructed without the live AbortSignals. A shared
 * attempt budget is not frozen in a single source's config. Older runtimes
 * also reported run_timeout when rounding alone reached the limit. */
export function matchesEnding(state: RunSummary, limits: CompletionFacts['limits'], warning?: ErrorInfo, recordedTimeout = false): boolean {
  const { status, counts, stop_reason: reason, errors } = state;
  if (warning && errors[warning.code] !== 1) return false;
  // A page error of the same code can suppress the run warning. When
  // present, its stage is independent evidence of which budget stopped us.
  const budgetStage = warning?.code === 'BUDGET_EXCEEDED' ? warning.stage : undefined;
  if (recordedTimeout && warning && budgetStage !== 'runtime') return false;
  // A timeout that reached a non-cancelled terminal commit always counted
  // the budget error, either on a page or at the warning checkpoint.
  if (recordedTimeout && status !== null && status !== 'cancelled' && !errors.BUDGET_EXCEEDED) return false;
  const limit = limitDecision(state, limits, {
    stopped: status === null || status === 'cancelled',
    batchLimit: budgetStage === 'batch' || (!warning && reason === 'max_total_attempts' && !!errors.BUDGET_EXCEEDED),
    timedOut: state.elapsed_ms === limits.run_timeout_ms &&
      (recordedTimeout || budgetStage === 'runtime' || (budgetStage !== 'batch' && reason === 'run_timeout')),
  });
  // A pause can arrive after the final page. Early resume then observes
  // only the cooldown, with all pages complete and no active stop signal.
  const allDone = counts.succeeded_pages > 0 && !counts.failed_pages && !counts.pending_pages &&
    !Object.keys(errors).length;
  const complete = status === 'success' || (status === null && reason === 'rate_limited' && allDone);
  if (state.coverage !== (limit.capped ? 'capped' : complete ? 'complete' : 'unknown')) return false;
  if (status === null) return reason === 'caller_paused' || (reason === 'rate_limited' && !!state.not_before);
  if (state.lifecycle_state !== (status === 'failed' || status === 'cancelled' ? status : 'completed')) return false;
  if (status === 'cancelled') return reason === 'caller_cancelled';
  if ((status === 'failed') !== (counts.succeeded_pages === 0)) return false;
  if (status === 'success') return !limit.capped && allDone && reason === (limit.reason ?? 'queue_exhausted');
  if (limit.reason) return reason === limit.reason;
  if (warning) return reason === warning.code;
  return reason === 'page_failures' ? counts.failed_pages > 0 : Object.hasOwn(errors, reason);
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
    if (facts.phase === 'before_cleanup') return facts.deliveryFailure ? { kind: 'error', error: facts.deliveryFailure } : { kind: 'drain' };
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
  // The stored elapsed time is rounded up. Reaching the displayed limit
  // alone does not mean the monotonic deadline stopped the run.
  const timedOut = facts.elapsedMs >= facts.limits.run_timeout_ms &&
    failure?.code === 'BUDGET_EXCEEDED' && failure.stage === 'runtime';
  const { capped, reason } = limitDecision(current, facts.limits, {
    stopped: paused || cancelled, timedOut,
    batchLimit: failure?.code === 'BUDGET_EXCEEDED' && failure.stage === 'batch',
  });
  const incomplete = current.counts.failed_pages > 0 || current.counts.pending_pages > 0 || !!failure || capped ||
    (paused && Object.keys(current.errors).length > 0);
  const status = cancelled ? 'cancelled' : !incomplete ? 'success' : current.counts.succeeded_pages > 0 ? 'partial' : 'failed';
  const warning = failure && !['PAUSED', 'CANCELLED'].includes(failure.code) && !current.errors[failure.code] ? failure : undefined;
  return {
    kind: 'finish', effectiveFailure: failure, warning,
    eventType: paused ? 'run_paused' : 'run_finished',
    summary: {
      ...current, seq: facts.nextSeq,
      lifecycle_state: paused ? 'paused' : cancelled ? 'cancelled' : status === 'failed' ? 'failed' : 'completed', status: paused ? null : status,
      coverage: capped ? 'capped' : incomplete ? 'unknown' : 'complete', resumable: paused,
      stop_reason: paused ? pausedReason! : cancelled ? 'caller_cancelled' :
        reason ?? failure?.code ?? (current.counts.failed_pages ? 'page_failures' : 'queue_exhausted'),
      finished_at: paused ? null : facts.finishedAt,
    },
  };
}
